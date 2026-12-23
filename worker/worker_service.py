"""Runs in the worker container. Keeps the catalog worker going with the AI chosen under Settings → AI in MotionBase,
and passes the official Codex or Claude sign-in (a link and a code) to that page. The sign-in itself stays here."""
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time
from urllib.request import Request, urlopen

from catalog_worker import parse_args

SIGN_IN = {"codex": ["codex", "login", "--device-auth"], "claude": ["claude", "auth", "login"]}
STATUS = {"codex": ["codex", "login", "status"], "claude": ["claude", "auth", "status"]}
KEYS = {"claude": ("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"), "gemini": ("GEMINI_API_KEY",)}
EXPIRES = 15 * 60


def tool_env():
    return {k: v for k, v in os.environ.items() if not k.startswith("MOTIONBASE_")}


def signed_in(ai):
    if any(os.getenv(k) for k in KEYS.get(ai, ())):
        return True
    if ai in STATUS:
        try:
            return subprocess.run(STATUS[ai], env=tool_env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL, timeout=30).returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False
    return ai == "command" or (Path.home() / ".gemini/oauth_creds.json").exists()


class SignIn:
    """One run of the tool's own sign-in command. Its output is only kept in memory and never logged."""

    def __init__(self, ai, command=None):
        self.ai, self.output, self.sent, self.cancelled, self.noticed = ai, "", False, False, False
        self.started = time.monotonic()
        self.process = subprocess.Popen(command or SIGN_IN[ai], env=tool_env(), stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        while data := os.read(self.process.stdout.fileno(), 65536):
            self.output = (self.output + data.decode(errors="replace"))[-20000:]

    def running(self):
        if self.process.poll() is None and time.monotonic() - self.started > EXPIRES:
            self.stop()
        return self.process.poll() is None

    def enter(self, code):
        if self.running() and not self.sent:
            self.sent = True
            try:
                self.process.stdin.write(code.encode() + b"\n")
                self.process.stdin.flush()
            except OSError:
                pass  # it ended by itself; its last line says why

    def stop(self):
        if self.process.poll() is None:
            os.killpg(self.process.pid, signal.SIGKILL)
            self.process.wait()

    def status(self):
        if self.cancelled:
            return None
        running = self.running()
        if not running:
            self.reader.join(2)
        text = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]", "", self.output)
        if not running:
            if self.process.returncode == 0:
                return dict(ai=self.ai, state="done")
            lines = [x.split("prompted > ")[-1].strip() for x in text.splitlines()]
            last = next((x for x in reversed(lines) if x and "https://" not in x), "")
            expired = time.monotonic() - self.started > EXPIRES
            return dict(ai=self.ai, state="failed", error="The sign-in took too long. Start again." if expired else last[:300])
        url = re.search(r"https://[^\s\"'<>]+(?=\s)", text)
        code = re.search(r"\b[A-Z0-9]{4}-[A-Z0-9]{4,8}\b", text) if self.ai == "codex" else None
        ready = url and (code or self.ai != "codex")
        return dict(ai=self.ai, state="checking" if self.sent else "waiting" if ready else "starting",
                    url=url.group(0) if ready else None, code=code.group(0) if code else None)


class Service:
    def __init__(self):
        self.standard = os.getenv("WORKER_AI") or "codex"
        self.runner = self.standard
        self.owner = os.getenv("WORKER_NAME") or "worker"
        self.child = self.active = self.login = None
        self.signed, self.checked, self.retry_at = {}, -math.inf, 0
        self.shutdown = threading.Event()

    def child_args(self):
        own = self.runner == self.standard  # WORKER_MODEL and WORKER_COMMAND belong to the AI set on the container
        return ["--follow", "--follow-interval", "15", "--owner", self.owner, "--runner", self.runner,
                "--model", os.getenv("WORKER_MODEL", "") if own else "",
                "--command", os.getenv("WORKER_COMMAND", "") if self.runner == "command" else ""]

    def beat(self):
        options = parse_args(self.child_args())
        body = dict(service=True, owner=self.owner, runner=self.runner, model=options.model, effort=options.reasoning_effort,
                    active=self.active if self.child else None, signed_in=self.signed, login=self.login and self.login.status())
        request = Request(os.environ["MOTIONBASE_URL"].rstrip("/") + "/api/agent/v1/catalog/heartbeat", json.dumps(body).encode(), headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + os.environ["MOTIONBASE_TOKEN"]})
        try:
            with urlopen(request, timeout=20) as response:
                return json.loads(response.read())
        except (OSError, ValueError):
            return None  # MotionBase is restarting or unreachable. Keep working and try again.

    def obey(self, command):
        kind = command.get("type")
        if kind == "sign-in" and command.get("ai") in SIGN_IN:
            if self.login:
                self.login.stop()
            self.login = SignIn(command["ai"])
        elif kind == "code" and self.login:
            self.login.enter(command.get("code", ""))
        elif kind == "cancel" and self.login:
            self.login.stop()
            self.login.cancelled = True

    def step(self):
        if self.login and not self.login.noticed and not self.login.running():
            self.login.noticed = True
            self.checked = -math.inf  # look right away whether it worked
        if time.monotonic() - self.checked > 60:
            self.signed = {ai: signed_in(ai) for ai in dict.fromkeys(["codex", "claude", self.standard])}
            self.checked = time.monotonic()
        reply = self.beat() or {}
        if reply:
            self.runner = reply.get("runner") or self.standard
            if reply.get("command"):
                self.obey(reply["command"])
        if self.child and self.child.poll() is not None:
            switching, self.child = self.active != self.runner, None
            self.retry_at = 0 if switching else time.monotonic() + 60
        if self.child and self.active != self.runner:
            self.child.terminate()  # it finishes the video it is working on first
        elif not self.child and self.signed.get(self.runner) and time.monotonic() >= self.retry_at:
            self.active = self.runner
            self.child = subprocess.Popen([sys.executable, str(Path(__file__).with_name("catalog_worker.py")), *self.child_args()])

    def run(self):
        while not self.shutdown.is_set():
            self.step()
            self.shutdown.wait(3)
        if self.login:
            self.login.stop()
        if self.child:
            self.child.terminate()
            self.child.wait()


if __name__ == "__main__":
    if not all(os.getenv(k) for k in ("MOTIONBASE_URL", "MOTIONBASE_TOKEN")):
        raise SystemExit("Set MOTIONBASE_URL and MOTIONBASE_TOKEN.")
    service = Service()
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda *_: service.shutdown.set())
    print("Worker started. Choose and sign in to an AI in MotionBase under Settings → AI.", flush=True)
    service.run()
