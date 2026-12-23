import os
import sys
import time
import unittest
from unittest.mock import Mock, patch

import worker_service
from worker_service import Service, SignIn


def until(check):
    for _ in range(100):
        if value := check():
            return value
        time.sleep(.05)
    raise AssertionError("timed out")


def tool(script):
    return [sys.executable, "-u", "-c", script]


class Signing(unittest.TestCase):
    def test_codex_shows_a_link_and_code_then_finishes(self):
        login = SignIn("codex", tool("import time\nprint('Welcome [v\\x1b[90m0.1\\x1b[0m]\\n \\x1b[94mhttps://auth.openai.com/codex/device\\x1b[0m\\n"
                                     " code\\n \\x1b[94mI7YR-NYO0S\\x1b[0m\\n'); time.sleep(.6)"))
        s = until(lambda: login.status()["state"] == "waiting" and login.status())
        self.assertEqual((s["url"], s["code"]), ("https://auth.openai.com/codex/device", "I7YR-NYO0S"))
        self.assertEqual(until(lambda: not login.running() and login.status()), dict(ai="codex", state="done"))

    def test_claude_takes_a_pasted_code_and_explains_a_refusal(self):
        script = ("import os\nassert not any(k.startswith('MOTIONBASE_') for k in os.environ)\n"
                  "c = input('visit:\\nhttps://claude.ai/oauth/authorize?x=1\\nPaste code here if prompted > ')\n"
                  "raise SystemExit(0 if c == 'good#code' else 'Could not log in: refused')")
        for code, state in (("good#code", "done"), ("bad", "failed")):
            with patch.dict(os.environ, MOTIONBASE_TOKEN="secret"):
                login = SignIn("claude", tool(script))
            s = until(lambda: login.status()["state"] == "waiting" and login.status())
            self.assertEqual((s["url"], s["code"]), ("https://claude.ai/oauth/authorize?x=1", None))
            login.enter(code)
            until(lambda: not login.running())
            self.assertEqual(login.status()["state"], state)
        self.assertEqual(login.status()["error"], "Could not log in: refused")

    def test_can_be_cancelled(self):
        login = SignIn("claude", tool("import time; time.sleep(60)"))
        login.stop()
        self.assertFalse(login.running())


class Choosing(unittest.TestCase):
    def test_starts_when_signed_in_and_switches_after_the_current_video(self):
        started = []

        class Child:
            def __init__(self, cmd):
                started.append(cmd[cmd.index("--runner") + 1:][:3])
                self.code, self.asked = None, False

            def poll(self):
                return self.code

            def terminate(self):
                self.asked = True
        signed = {"codex": False, "claude": True}
        with patch.dict(os.environ, WORKER_AI="codex", WORKER_MODEL="gpt-x"), \
                patch.object(worker_service, "signed_in", signed.get), patch.object(worker_service.subprocess, "Popen", Child):
            service = Service()
            service.beat = Mock(return_value={"runner": None})
            service.step()
            self.assertEqual(started, [])
            signed["codex"], service.checked = True, float("-inf")
            service.step()
            self.assertEqual(started, [["codex", "--model", "gpt-x"]])
            service.beat.return_value = {"runner": "claude"}
            service.step()
            self.assertTrue(service.child.asked)
            self.assertEqual(len(started), 1)
            service.child.code = 0
            service.step()
            self.assertEqual(started[1], ["claude", "--model", ""])  # the container's model belongs to Codex
            service.beat.return_value = None  # MotionBase restarts: keep going as before
            service.step()
            self.assertFalse(service.child.asked)

    def test_a_whole_sign_in_from_the_page(self):
        reports, commands = [], [dict(type="sign-in", ai="claude"), dict(type="code", code="bad"), dict(type="cancel")]

        def beat():
            reports.append(service.login and service.login.status())
            state = (reports[-1] or {}).get("state")
            ready = {3: True, 2: state == "waiting", 1: state == "failed"}.get(len(commands))
            return dict(runner=None, command=commands.pop(0) if ready else None)
        script = tool("input('https://claude.ai/x\\nPaste code here if prompted > '); raise SystemExit('Refused')")
        checks = Mock(return_value=False)
        with patch.object(worker_service, "signed_in", checks), patch.dict(worker_service.SIGN_IN, claude=script):
            service = Service()
            service.beat = beat
            until(lambda: service.step() or (not commands and reports[-1] is None))
        self.assertIn(dict(ai="claude", state="failed", error="Refused"), reports)
        self.assertGreater(checks.call_count, 2)  # looked again when the sign-in ended


if __name__ == "__main__":
    unittest.main()
