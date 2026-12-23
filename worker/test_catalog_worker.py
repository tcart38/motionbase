import unittest
from datetime import datetime
from unittest.mock import Mock
from pathlib import Path
import os
import sys
import subprocess
import json
import io
import shutil
import tempfile
from contextlib import redirect_stdout
from unittest.mock import patch

from catalog_worker import (supervise, Lease, Stop, ToolError, inspect_preview, parse_args,
                            review, failure, mcp, Rejected, limit_time, prompt, follow, read_answer, run_sampled, shrink,
                            analyze_video, runner_command)
from catalog_telemetry import Telemetry, price, token_usage


def preview(file_id, state="review", **kw):
    return dict(dict(file_id=file_id, dry_run=True, state=state, preview_hash="hash",
                     added=[], existing=[], conflicts=[], warnings=[], suggestions=[], created=[]), **kw)



class Recovery(unittest.TestCase):
    def test_lost_responses_and_context_reset(self):
        videos = iter([1, 2])
        done = []
        renewals = []
        unavailable = [True]
        decision = dict(outcome="review", ai_description="sample", evidence="00:00",
                        watched_full_video=True, tags=[])
        worker = Mock(side_effect=[OSError("context stopped"), decision, decision])

        def call(name, **args):
            if name == "catalog_runs":
                if unavailable:
                    unavailable.pop()
                    raise ConnectionError()
                return [dict(id=3, state="finished" if len(done) == 2 else "active")]
            if name == "taxonomy":
                return {}
            if name == "catalog_next":
                self.assertTrue(args["recover"])
                file_id = next(videos)
                return dict(lease=str(file_id), status="watch", file_id=file_id)
            if name == "catalog_renew":
                renewals.append(args["lease"])
            if name == "catalog_submit" and args["dry_run"]:
                return preview(int(args["lease"]))
            if name == "catalog_submit" and not args["dry_run"]:
                self.assertEqual(args["preview_hash"], "hash")
                done.append(args["lease"])
                if len(done) == 1:
                    raise ConnectionError("lost acknowledgement")
                return dict(state="review")

        supervise(3, "test", "mock", call, worker, lambda _: None)
        self.assertEqual(done, ["1", "2"])
        self.assertEqual(renewals, ["1"])

    def test_paused_never_launches(self):
        worker = Mock()
        supervise(3, "test", "mock", lambda name: [dict(id=3, state="paused")], worker)
        worker.assert_not_called()


def event(tool, args, content, structured=None):
    return dict(type="item.completed", item=dict(type="mcp_tool_call", server="codex_apps",
                tool="video_understanding." + tool,
                arguments=args, status="completed", result=dict(content=content, structured_content=structured)))


def meta(duration=1, audio=True):
    t = Telemetry("/clip", duration)
    t.event(event("get_metadata", {"path": "/clip"}, [],
                  dict(duration_seconds=duration, has_audio=audio, source_ref="source")))
    return t


def page(start=0, end=1, next_cursor=None, audio=True, **extra):
    args = dict(start=start, end=end, fps=4, modalities=["frames", "audio"] if audio else ["frames"],
                source_ref="source")
    args.update(extra)
    first = dict(window_seconds=[start, end], frame_count=1, next_cursor=next_cursor)
    content = [dict(type="text", text=json.dumps(first)), dict(type="image", data="private")]
    if audio:
        content.append(dict(type="audio", data="private"))
    return event("video_view", args, content)


def report(duration=1, audio=True):
    return dict(duration_ms=duration*1000, has_audio=audio, audio_status="silent" if audio else "absent",
                windows=[dict(start_ms=0, end_ms=duration*1000, frames=True, audio=audio,
                              fps=4, pages=1, detail=False, pagination_complete=True)])


class Coverage(unittest.TestCase):
    def test_replies_shortened_by_codex_are_followed_but_not_verified(self):
        def shortened(e):
            inner = json.dumps(dict(content=e["item"]["result"]["content"], isError=False))
            e["item"]["result"] = dict(content=[dict(type="text", text=inner[:-40] + "…9 chars truncated…" + inner[-12:])])
            return e
        t = meta(2)
        t.event(shortened(page(0, 2, "next")))
        t.event(shortened(page(0, 2, cursor="next")))
        c = t.coverage(report(2))
        self.assertEqual((c["status"], c["failures"]), ("unverifiable", []))
        t = meta(2)
        t.event(shortened(page(0, 2, "next")))  # last page never requested
        self.assertEqual(t.coverage(report(2))["status"], "incomplete")
        t = meta(2)
        t.event(shortened(page(0, 1)))  # second half never requested
        self.assertEqual(t.coverage(report(2))["status"], "incomplete")

    def test_exhaustive_paginated_long_video_with_followup(self):
        duration = 66*60
        t = meta(duration)
        for start in range(0, duration, 60):
            t.event(page(start, start+60, "next"))
            t.event(page(start, start+60, cursor="next"))
        t.event(page(2, 3, fps=12))
        c = t.coverage(report(duration))
        self.assertEqual((c["status"], c["source"], c["audio_status"]), ("complete", "cli", "silent"))
        self.assertEqual(c["windows"][0]["frame_count"], 2)
        self.assertEqual(c["windows"][0]["pages"], 2)
        self.assertTrue(c["windows"][-1]["detail"])
        self.assertNotIn("private", json.dumps(c))
        self.assertNotIn("source_ref", json.dumps(c))

    def test_gaps_even_when_model_reports_complete(self):
        t = meta()
        t.event(page(0, .1))
        t.event(page(.8, 1))
        c = t.coverage(report())
        self.assertEqual(c["status"], "incomplete")
        self.assertEqual(c["uncovered"], [dict(start_ms=100, end_ms=800)])
        self.assertEqual(c["audio_uncovered"], c["uncovered"])

    def test_cursor_continuation_tolerates_number_format_omitted_defaults_and_retry(self):
        t = meta()
        t.event(page(0, 1, "next", max_resolution=None))
        t.event(page(0.0, 1.0, cursor="next", fps=4.0))
        t.event(page(0, 1, cursor="next"))
        c = t.coverage(report())
        self.assertNotIn("Cursor chain mismatch", c["failures"])
        self.assertEqual(c["status"], "complete")

    def test_cursor_leak_or_changed_fps_or_wrong_source(self):
        for events in ([page(next_cursor="next")], [page(next_cursor="next"), page(cursor="next", fps=5)],
                       [page(source_ref="other")], []):
            t = meta()
            for e in events:
                t.event(e)
            self.assertEqual(t.coverage(report())["status"], "incomplete")

    def test_absent_track_partial_audio_and_unsupported_audio(self):
        t = meta(audio=False)
        t.event(page(audio=False))
        self.assertEqual(t.coverage(report(audio=False))["status"], "complete")
        t = meta()
        t.event(page(audio=False))
        self.assertEqual(t.coverage(report())["status"], "incomplete")
        unsupported = dict(report(audio=False), has_audio=True, audio_status="unsupported")
        self.assertEqual(t.coverage(unsupported)["status"], "unverifiable")
        t = meta()
        e = page()
        e["item"]["result"]["content"].insert(-1, dict(type="text", text="Audio samples [0, 12000) at 24000 Hz."))
        t.event(e)
        c = t.coverage(report())
        self.assertEqual(c["status"], "incomplete")
        self.assertEqual(c["audio_uncovered"], [dict(start_ms=500, end_ms=1000)])

    def test_opaque_telemetry_never_independently_complete(self):
        t = meta()
        t.event(event("video_view", {}, []))
        self.assertEqual(t.coverage(report())["status"], "unverifiable")
        self.assertEqual(t.coverage(report())["source"], "model")
        partial = report()
        partial["windows"][0]["pagination_complete"] = False
        self.assertEqual(t.coverage(partial)["status"], "incomplete")

    def test_metadata_only_or_failed_tool_never_sufficient(self):
        t = meta()
        t.event(event("video_view", {"modalities": []}, []))
        failed = page()
        failed["item"]["status"] = "failed"
        t.event(failed)
        c = t.coverage(report())
        self.assertEqual(c["status"], "incomplete")
        self.assertIn("video_view failed", c["failures"])

    def test_mcp_prefixed_tool_name(self):
        t = meta()
        e = page()
        e["item"]["tool"] = "mcp__video__video_view"
        t.event(e)
        self.assertEqual(t.coverage(report())["status"], "complete")

    def test_model_window_without_pages_is_incomplete_and_not_submitted(self):
        declared = report()
        declared["windows"].append(dict(declared["windows"][0], pages=0))
        c = meta().coverage(declared)
        self.assertEqual((c["status"], c["source"]), ("incomplete", "model"))
        self.assertEqual([w["pages"] for w in c["windows"]], [1])

    def test_cli_usage_and_pricing(self):
        usage = token_usage(dict(input_tokens=1000, cached_input_tokens=400, output_tokens=200,
                                 reasoning_output_tokens=150))
        self.assertEqual(usage["total_tokens"], 1200)
        self.assertEqual(usage["reasoning_tokens"], 150)
        self.assertAlmostEqual(price(usage, (10, 5, 40)), .016)
        del usage["cached_input_tokens"]
        self.assertIsNone(price(usage, (10, 5, 40)))
        self.assertIsNone(price(usage, None))
        t = meta()
        t.event(dict(type="turn.failed", error={"message": "HTTP 429"}))
        self.assertEqual(t.provider_error, "rate_limit")


class Supervisor(unittest.TestCase):
    def exercise(self, decisions, *flags, preview_fn=None, run=None, taxonomy=None, **kwargs):
        options = parse_args(["3", "--owner", "worker", "--model", "test", *flags])
        if "--state-dir" not in flags:
            options.state_dir = None
        self.results, self.sleep = [], []
        self.worker = Mock(side_effect=decisions)

        def call(name, **args):
            if name == "catalog_runs":
                return [run or dict(id=3, state="active" if len(self.results) < 4 else "finished")]
            if name == "taxonomy":
                return taxonomy or {}
            if name == "catalog_next":
                return dict(status="watch", file_id=len(self.results)+1, filename="test.mp4",
                            revision=2, lease="private", **kwargs)
            if name == "catalog_renew":
                return {}
            self.assertEqual(name, "catalog_submit")
            if args["dry_run"]:
                return (preview_fn or preview)(len(self.results)+1, args["outcome"])
            self.results.append(args)
            return dict(state=args["outcome"])

        with redirect_stdout(io.StringIO()) as out:
            supervise(3, "worker", "test", call, self.worker, self.sleep.append, options)
        return out.getvalue()

    def test_limit_waits_keep_lease_and_retry_same_clip(self):
        limit = failure("429", "rate_limit")
        with patch("catalog_worker.time.time", return_value=100):
            self.exercise([limit, dict(limit, reset_at=400, usage={"total_tokens": 5}),
                           dict(outcome="review", tags=[], tokens=10)],
                          "--retries", "0", "--systemic-limit", "1", "--max-videos", "1", "--token-budget", "100")
        self.assertEqual(self.sleep, [900, 300])
        self.assertEqual(len(self.results), 1)
        self.assertEqual(self.results[0]["outcome"], "review")
        self.assertEqual(self.results[0]["tokens"], 15)
        self.assertEqual(self.results[0]["usage"]["unknown_attempts"], 0)

    def test_limit_without_reset_time_fails_the_clip_after_three_waits(self):
        limit = failure("429", "rate_limit")
        self.exercise([limit] * 4, "--retries", "0", "--systemic-limit", "1", "--max-videos", "1")
        self.assertEqual(self.sleep, [900, 900, 900])
        self.assertEqual(self.results[0]["outcome"], "failed")

    def test_codex_limit_output_and_scoped_session_log(self):
        original = subprocess.Popen
        def stub(cmd, **kw):
            code = """import sys
print('{"type":"turn.failed","error":{"message":"usage_limit_reached"}}')
print("You've hit your usage limit. Try again in 25 minutes", file=sys.stderr)
sys.exit(1)"""
            return original([sys.executable, "-c", code], **kw)
        with patch("catalog_worker.download"), patch("catalog_worker.subprocess.Popen", side_effect=stub), \
                patch("catalog_worker.time.time", return_value=100):
            result = review(dict(filename="x.mp4"), {}, "test", parse_args(["1"]), lambda: None, lambda: 10)
        self.assertEqual(result["failure_code"], "rate_limit")
        self.assertEqual(result["reset_at"], 1600)
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, CODEX_HOME=root):
            folder = Path(root) / "sessions/2026/12/16"
            folder.mkdir(parents=True)
            for name, reset in [("mine", 500), ("other", 900)]:
                (folder / f"rollout-{name}.jsonl").write_text(json.dumps(dict(payload=dict(
                    rate_limits=dict(primary=dict(used_percent=100, resets_at=reset))))))
            t = meta()
            t.event(dict(type="thread.started", thread_id="mine"))
            self.assertEqual(limit_time(t), 500)

    def test_codex_reset_formats(self):
        now = datetime(2026, 12, 16, 20, 0)
        with patch("catalog_telemetry.time.time", return_value=now.timestamp()):
            for message, expected in [
                ("Usage limit reached. Try again at 1:15 AM", datetime(2026, 12, 17, 1, 15).timestamp()),
                ("429 try again on December 21, 2026 at 2:10 PM", datetime(2026, 12, 21, 14, 10).timestamp()),
                ("rate_limit_exceeded resets_at: 1800000000", 1800000000),
                ("2026-12-16T10:12:00Z Rate limit. Retry-After: 45", now.timestamp() + 45),
                ("Usage limit. Resets at 2027-01-01T00:00:00Z", 1798761600),
            ]:
                t = meta()
                t.event(dict(type="error", message=message))
                self.assertEqual(t.reset_at, expected, message)

    def test_blank_replay_and_rejected_answer_preserve_usage(self):
        with tempfile.TemporaryDirectory() as root:
            flags = ["--state-dir", root, "--max-videos", "1"]
            self.exercise([dict(outcome="review", tags=[], tokens=20)], *flags,
                          preview_fn=Mock(side_effect=ToolError("lost")))
            path = next(Path(root).rglob("1-2-0.json"))
            saved = json.loads(path.read_text())
            saved["decision"]["ai_description"] = "   "
            path.write_text(json.dumps(saved))
            with patch("catalog_worker.download"):
                self.exercise([], *flags)
            self.assertNotIn("ai_description", self.results[0])
            bad = dict(outcome="review", tags=[], tokens=20, cost_usd=.1)
            out = self.exercise([bad], *flags, preview_fn=Mock(side_effect=[
                Rejected("moments[0].title too long"), preview(1, "failed")]))
            self.assertIn("moments[0].title", out)
            self.assertEqual(self.results[0]["failure_code"], "schema")
            self.assertEqual(self.results[0]["tokens"], 20)
            self.assertEqual(self.results[0]["cost_usd"], .1)
            self.exercise([bad], *flags, preview_fn=Mock(side_effect=ToolError("lost")))
            self.exercise([], *flags, "--fail-saved", "1")
            self.assertEqual(self.results[0]["tokens"], 20)
            self.assertEqual(self.results[0]["outcome"], "failed")
            self.worker.assert_not_called()

    def test_mcp_field_error_and_search_prompt(self):
        with patch.dict(os.environ, MOTIONBASE_TOKEN="secret", MOTIONBASE_URL="https://unused.invalid"), \
                patch("catalog_worker.urlopen") as network:
            network.return_value.__enter__.return_value.read.return_value = json.dumps(dict(result=dict(
                isError=True, content=[dict(text="MotionBase returned 400: tags[1].name secret private")]))).encode()
            with self.assertRaisesRegex(Rejected, "tags") as error:
                mcp("catalog_submit", lease="private")
            self.assertNotIn("secret", str(error.exception))
            self.assertNotIn("private", str(error.exception))
        self.assertEqual(parse_args(["1"]).model, "gpt-6.3-astra")
        for word in ("plain-English ai_description", "search", "palette", "mood", "timing", "source caption"):
            self.assertIn(word, prompt("clip", {}, {}))

    def test_systemic_video_failures(self):
        self.exercise([failure("no video tool")] * 2)
        self.assertEqual(len(self.results), 2)

    def test_stops_at_quality_and_token_limits(self):
        decision = dict(outcome="review", tags=[], tokens=40)
        for flags in (["--token-budget", "80"], ["--max-videos", "2"], ["--checkpoint", "2"]):
            self.exercise([decision]*2, *flags)
            self.assertEqual(len(self.results), 2)
        out = self.exercise([decision], "--cost-budget", "1")
        self.assertIn("Cannot measure", out)
        self.exercise([decision], run=dict(id=3, state="active", usage=dict(remaining_tokens=20)))
        self.assertEqual(len(self.results), 1)

    def test_retry_overhead_and_configured_approximation(self):
        attempt = dict(failure("busy", "provider"), usage={"input_tokens": 10, "output_tokens": 5,
                                                         "total_tokens": 15})
        decision = dict(outcome="review", tags=[], usage={"input_tokens": 20, "output_tokens": 5,
                                                         "total_tokens": 25})
        self.exercise([attempt, decision], "--input-price", "20", "--cached-input-price", "20",
                      "--output-price", "40", "--cost-budget", ".001")
        self.assertEqual(len(self.results), 1)
        item = self.results[0]
        self.assertEqual(item["tokens"], 40)
        self.assertEqual(item["usage"]["retry_tokens"], 15)
        self.assertAlmostEqual(item["usage"]["estimated_cost_usd"], .001)
        self.assertNotIn("cost_usd", item)

    def test_preview_is_inspected_before_commit(self):
        decision = dict(outcome="done", tags=[], moments=[])
        for invalid in (dict(added=["unexpected"]), dict(warnings=["review"]), dict(conflicts=["conflict"])):
            self.exercise([decision], preview_fn=lambda i, state: preview(i, state, **invalid))
            self.assertEqual(self.results, [])
        self.assertEqual(inspect_preview(preview(1, moments=dict(proposed=1, skipped=[dict(kind="tag")])),
                                         dict(file_id=1), dict(outcome="review", tags=[], moments=[{}]), {}), "hash")

    def test_interruption_preserves_pending_decision_without_lease(self):
        decision = dict(outcome="review", tags=[], tokens=20)
        with tempfile.TemporaryDirectory() as root:
            flags = ["--state-dir", root, "--max-videos", "1"]
            self.exercise([decision], *flags, preview_fn=Mock(side_effect=ToolError("rejected")))
            self.assertEqual(self.results, [])
            path = next(Path(root).rglob("1-2-0.json"))
            self.assertNotIn("private", path.read_text())
            with patch("catalog_worker.download") as transfer:
                self.exercise([], *flags)
                transfer.assert_called_once()
                self.worker.assert_not_called()
            self.assertEqual(self.results[0]["tokens"], 20)
            self.assertFalse(path.exists())

    def test_lease_renewal_and_expired_lease(self):
        call = Mock(side_effect=[{}, ToolError("expired")])
        with Lease(call, "one", interval=.003) as lease:
            self.assertTrue(lease.lost.wait(2))
            with self.assertRaises(Stop):
                lease.check()
        self.assertEqual(call.call_count, 2)

    def test_short_transfer_fails_before_codex(self):
        video = dict(filename="clip.mp4", url="http://unused", bytes=7)
        options = parse_args(["1"])
        with patch("catalog_worker.urlopen") as network, patch("catalog_worker.run_codex") as launch:
            stream = network.return_value.__enter__.return_value
            stream.status = 200
            stream.read1.side_effect = [b"short", b""]
            result = review(video, {}, "test", options, lambda: None, lambda: 60)
            self.assertEqual(result["failure_code"], "download")
            launch.assert_not_called()

    def test_canonical_alias_can_be_a_suggestion(self):
        category = dict(id=3, name="Motion", is_system=False, aliases=[dict(alias="snap in", name="Pop")],
                        catalog_policy="suggest")
        shown = preview(1, suggestions=[dict(category="Motion", name="Snap_In")])
        submitted = dict(outcome="done", tags=[dict(category_id=3, name="Snap-In")])
        self.assertEqual(inspect_preview(shown, dict(file_id=1), submitted, dict(categories=[category])), "hash")

    def test_failed_outbox_cannot_replay_on_another_server_or_manual_retry(self):
        with tempfile.TemporaryDirectory() as root:
            arguments = ["--state-dir", root, "--max-videos", "1"]
            with patch.dict(os.environ, MOTIONBASE_URL="http://first.invalid"):
                self.exercise([failure("bad")], *arguments, preview_fn=Mock(side_effect=ConnectionError()))
                self.exercise([dict(outcome="review", tags=[])], *arguments, previous_failures=1)
                self.assertEqual(self.results[0]["outcome"], "review")
            with patch.dict(os.environ, MOTIONBASE_URL="http://second.invalid"):
                self.exercise([dict(outcome="review", tags=[])], *arguments)
                self.assertEqual(self.results[0]["outcome"], "review")

    def test_isolated_cli_structured_answer_and_moments(self):
        # Execute an offline Python stub in place of Codex. Exercise stdin, the
        # streaming event consumer, structured answer and credential isolation.
        original = subprocess.Popen
        moment = dict(start_ms=100, end_ms=700, title="Letter jump", description="Weight shift",
                      sound_cue="silent", tags=[], confidence=.9, evidence="00:00.3")
        decision = dict(outcome="review", evidence="00:00", ai_description="Letters jump",
                        tags=[], watched_full_video=True, moments=[moment], coverage=report())
        video = dict(filename="clip.mp4", duration=1, generate_moments=True, lease="lease-private")
        options = parse_args(["3", "--model", "test", "--reasoning-effort", "medium"])

        def stub(cmd, **kwargs):
            self.assertIn("--ignore-user-config", cmd)
            self.assertIn('model_reasoning_effort="medium"', cmd)
            self.assertNotIn("MOTIONBASE_TOKEN", kwargs["env"])
            self.assertNotIn("MOTIONBASE_URL", kwargs["env"])
            clip = str(Path(kwargs["cwd"]) / "original.mp4")
            events = [event("get_metadata", {"path": clip}, [],
                            dict(source_ref="source", duration_seconds=1, has_audio=True)),
                      page(), dict(type="turn.completed", usage=dict(input_tokens=82, output_tokens=18))]
            code = ("import sys\nprompt=sys.stdin.read()\nassert 'lease-private' not in prompt\n"
                    "assert 'style_guide' in prompt and 'MyRule' in prompt\n"
                    f"print({chr(10).join(map(json.dumps, events))!r})\n"
                    f"open('review.json','w').write({json.dumps(decision)!r})")
            return original([sys.executable, "-c", code], **kwargs)

        with patch.dict(os.environ, MOTIONBASE_TOKEN="private", MOTIONBASE_URL="http://unused.invalid"), \
                patch("catalog_worker.download"), patch("catalog_worker.subprocess.Popen", side_effect=stub):
            result = review(video, {"style_guide": "MyRule"}, "test", options, lambda: None, lambda: 10)
        self.assertEqual(result["moments"], [moment])
        self.assertEqual(result["usage"], dict(input_tokens=82, output_tokens=18, total_tokens=100))
        self.assertEqual(result["coverage"]["status"], "complete")

    def test_expired_renewal_preserves_answer_and_detects_rule_drift(self):
        decision = dict(outcome="review", tags=[], tokens=20)
        with tempfile.TemporaryDirectory() as root:
            flags = ["--state-dir", root, "--max-videos", "1"]
            with patch.object(Lease, "check", side_effect=[None, Stop("renewal failed")]):
                self.exercise([decision], *flags)
            self.assertEqual(self.results, [])
            self.assertTrue(next(Path(root).rglob("1-2-0.json")).is_file())
            out = self.exercise([], *flags, taxonomy={"style_guide": "New naming rules"})
            self.assertIn("style guide changed", out)
            self.worker.assert_not_called()
            with patch("catalog_worker.download"):
                self.exercise([], *flags)
                self.worker.assert_not_called()
            self.assertEqual(self.results[0]["tokens"], 20)


class Follow(unittest.TestCase):
    def options(self, *flags):
        options = parse_args(["--follow", "--owner", "w", "--model", "m", *flags])
        options.state_dir = None
        return options

    def test_arguments(self):
        self.assertEqual(self.options().follow_interval, 60)
        with redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            parse_args([])
        for argv in (["3", "--follow"], ["--follow", "--follow-interval", "0"]):
            with self.assertRaises(SystemExit), patch("sys.stderr", io.StringIO()):
                parse_args(argv)

    def test_serves_each_approved_run_then_polls_and_stops_on_ctrl_c(self):
        options = self.options("--follow-interval", "7")
        listings = iter([
            [dict(id=5, state="paused"), dict(id=4, state="active")],  # oldest active run first
            [dict(id=4, state="finished")],                              # drained: nothing approved yet
            [dict(id=4, state="finished")],                              # still nothing
            [dict(id=9, state="active"), dict(id=8, state="active")],
        ])
        served, sleeps = [], []

        def work(run_id, owner, model, call, wait, options):
            served.append((run_id, options.run_id, owner, model))
            return "finished"

        def wait(seconds):
            sleeps.append(seconds)
            if len(sleeps) == 2:
                options.shutdown.set()  # Ctrl+C while idle
            return options.shutdown.is_set()

        with redirect_stdout(io.StringIO()) as out:
            reason = follow(options, lambda name: next(listings), wait, work)
        self.assertEqual(served, [(4, 4, "w", "m")])
        self.assertEqual(sleeps, [7, 7])
        self.assertIsNone(reason)
        self.assertEqual(out.getvalue().count('"status": "idle"'), 1)

    def test_server_pauses_do_not_end_follow_but_operator_stops_do(self):
        # (stop reason, state of the run afterwards, does follow end?)
        for reason, state, ends in (
                ("paused", "paused", False),
                ("Quality checkpoint reached after 5 reviews", "paused", False),
                ("catalog_next rejected. Check run state and MCP settings.", "paused", False),
                ("Session video limit", "active", True),
                ("Reached tokens budget", "active", True),
                ("Repeated provider, coverage or transfer failures", "active", True)):
            options = self.options()
            served = []

            def work(run_id, *args, **kwargs):
                served.append(run_id)
                if not ends:
                    options.shutdown.set()
                return reason

            def call(name, served=served):
                return [dict(id=2, state="active" if not served else state)]

            with redirect_stdout(io.StringIO()):
                result = follow(options, call, lambda s: None, work)
            self.assertEqual(served, [2], reason)
            self.assertEqual(result, reason if ends else None, reason)

    def test_outage_while_listing_waits_and_retries(self):
        options = self.options()
        calls, sleeps = [], []

        def call(name):
            calls.append(name)
            if len(calls) == 1:
                raise ConnectionError("down")
            options.shutdown.set()
            return []

        with redirect_stdout(io.StringIO()):
            follow(options, call, sleeps.append, Mock())
        self.assertEqual(len(calls), 2)
        self.assertEqual(sleeps[0], 60)

    def test_follow_reuses_limit_waits_inside_the_run(self):
        options = self.options("--retries", "0", "--max-videos", "1")
        sleeps, results = [], []
        limit = failure("429", "rate_limit")
        worker = Mock(side_effect=[dict(limit, reset_at=400), dict(outcome="review", tags=[], tokens=1)])

        def call(name, **args):
            if name == "catalog_runs":
                return [dict(id=3, state="active")]
            if name == "taxonomy":
                return {}
            if name == "catalog_next":
                return dict(status="watch", file_id=1, filename="a.mp4", revision=1, lease="l")
            if name == "catalog_renew":
                return {}
            if args["dry_run"]:
                return preview(1, args["outcome"])
            results.append(args)
            return dict(state=args["outcome"])

        def work(run_id, owner, model, call, wait, options):
            return supervise(run_id, owner, model, call, worker, wait, options)

        with redirect_stdout(io.StringIO()), patch("catalog_worker.time.time", return_value=100):
            self.assertEqual(follow(options, call, sleeps.append, work), "Session video limit")
        self.assertEqual(sleeps, [300])
        self.assertEqual(len(results), 1)


class AnyProvider(unittest.TestCase):
    video = dict(file_id=1, filename="a.mp4", duration=2, naming_rule="Short", generate_moments=False,
                 transcript=dict(language="en", segments=[dict(start=0, end=1, text="hello springboard")]))
    answer = dict(outcome="done", evidence="At 0.5 s a circle", ai_description="A circle", title="Circle",
                  tags=[dict(category_id=1, name="Circle", confidence=.9, evidence="0.5 s")], moments=[])

    def clip(self, folder):
        clip = Path(folder) / "original.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=2",
                        "-pix_fmt", "yuv420p", str(clip)], check=True)
        return clip

    def sample(self, script):
        options = parse_args(["--follow", "--runner", "command", "--max-frames", "3",
                              "--command", f"{sys.executable} tool.py {{model}}", "--model", "m1"])
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            clip = self.clip(folder)
            (folder / "tool.py").write_text(script)
            rules = dict(categories=[dict(id=1, name="Shape", is_system=False), dict(id=9, name="Aspect Ratio", is_system=True)])
            return run_sampled(folder, clip, self.video, rules, options, lambda: None, 60)

    @unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
    def test_command_gets_frames_and_transcript_and_never_claims_a_full_viewing(self):
        script = ("import sys, os, json\np = sys.stdin.read()\n"
                  "shots = [f for f in os.listdir('.') if f.endswith('.jpg')]\n"
                  "assert len(shots) == 3 and all('@' + f in p for f in shots) and 'hello springboard' in p\n"
                  "assert sys.argv[1] == 'm1' and not os.path.exists('original.mp4')\n"
                  "assert not any(k.startswith('MOTIONBASE_') for k in os.environ)\n"
                  "assert 'Aspect Ratio' not in p\n"
                  f"print('Sure:', json.dumps({dict(self.answer, tags=self.answer['tags'] + [dict(self.answer['tags'][0], category_id=9)])!r}))")
        with patch.dict(os.environ, MOTIONBASE_TOKEN="secret"):
            result = self.sample(script)
        self.assertEqual((result["outcome"], result.get("filename")), ("done", "Circle"), result)
        self.assertIs(result["watched_full_video"], False)
        self.assertEqual([t["category_id"] for t in result["tags"]], [1])
        self.assertEqual((result["coverage"]["source"], result["coverage"]["frame_count"]), ("sampled", 3))
        self.assertEqual(result["coverage"]["audio_status"], "transcript")

    @unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
    def test_failures_are_explained(self):
        self.assertEqual(self.sample("print('no idea')")["failure_code"], "schema")
        limited = self.sample("import sys; sys.exit('429 usage limit reached, try again in 5 m')")
        self.assertEqual(limited["failure_code"], "rate_limit")
        self.assertGreater(limited["reset_at"], 0)
        self.assertEqual(self.sample("import sys; sys.exit('boom')")["failure_code"], "provider")

    @unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
    def test_large_files_get_a_smaller_copy_of_the_same_length(self):
        with tempfile.TemporaryDirectory() as tmp:
            small = shrink(self.clip(tmp), 10**9, 60)
            length = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(small)],
                                    capture_output=True, text=True, check=True).stdout
            self.assertAlmostEqual(float(length), 2, places=1)
            with self.assertRaises(ValueError):
                shrink(small.with_name("original.mp4"), 10, 60)

    def test_reads_wrapped_answers(self):
        wrapped = json.dumps(dict(type="result", is_error=False, result="", structured_output=self.answer, total_cost_usd=.02,
                                  usage=dict(input_tokens=5, cache_read_input_tokens=10, output_tokens=2)))
        answer, usage = read_answer(wrapped)
        self.assertEqual(answer, self.answer)
        self.assertEqual((usage["total_tokens"], usage["cost_usd"]), (17, .02))
        self.assertEqual(read_answer(json.dumps(dict(response="```json\n" + json.dumps(self.answer) + "\n```")))[0], self.answer)
        with self.assertRaises(ValueError):
            read_answer("nothing here")

    def test_frames_runner_only_takes_app_videos_and_priority_wins(self):
        runs = [dict(id=1, state="active", app=0, priority=0), dict(id=2, state="active", app=1, priority=0),
                dict(id=3, state="active", app=1, priority=4), dict(id=4, state="paused", app=1, priority=9)]
        for extra in (["--runner", "command", "--command", "x"], []):
            options = parse_args(["--follow", *extra])
            work = Mock(side_effect=lambda *a, **k: options.shutdown.set() or "finished")
            follow(options, lambda name: runs, lambda _: None, work)
            self.assertEqual(work.call_args.args[0], 3)
        options = parse_args(["--follow", "--runner", "claude"])
        waits, work = [], Mock()
        follow(options, lambda name: runs[:1], lambda s: (waits.append(s), options.shutdown.set()), work)
        self.assertEqual(len(waits), 1)
        work.assert_not_called()

    def test_model_and_effort_chosen_in_the_app_apply_to_one_video(self):
        options = parse_args(["--follow", "--runner", "claude"])
        self.assertEqual((options.model, options.reasoning_effort), ("sonnet", "high"))
        journal, decision = Mock(), dict(outcome="review", evidence="x", watched_full_video=False, tags=[])
        journal.pending.return_value = None

        def run(video):
            seen = []
            r = analyze_video(dict(file_id=1, lease="x", **video), {}, options, Mock(), lambda v, t, m: seen.append(m) or dict(decision),
                              lambda _: None, Mock(), Mock(limit=None), float("inf"), journal)
            return seen[0], r["model"], r["reasoning_effort"]
        chosen = dict(worker_ai=dict(claude=dict(model="opus", effort="low"), codex=dict(model="other")))
        self.assertEqual(run(chosen), ("opus", "opus", "low"))
        self.assertEqual(run(dict(worker_ai=dict(codex=dict(model="other")))), ("sonnet", "sonnet", "high"))
        self.assertEqual(run({}), ("sonnet", "sonnet", "high"))
        cmd = runner_command(options, {})
        self.assertEqual(cmd[-4:], ["--effort", "high", "--model", "sonnet"])

    def test_switches_to_an_urgent_video_and_survives_a_cancelled_one(self):
        options = parse_args(["--follow"])
        options.state_dir = None
        runs = [dict(id=1, state="active", app=1, priority=0)]

        def call(name, **args):
            if name == "catalog_runs":
                return runs
            if name == "catalog_next":
                return dict(lease="x", status="watch", file_id=1, filename="a.mp4")
            if name == "catalog_submit":
                runs.append(dict(id=2, state="active", app=1, priority=1))
                raise ToolError("MotionBase returned 409: Lease expired or already submitted")
            return {}
        decision = dict(outcome="review", evidence="x", watched_full_video=True, tags=[])
        self.assertEqual(supervise(1, "o", "m", call, lambda *a: dict(decision), lambda _: None, options), "priority")
