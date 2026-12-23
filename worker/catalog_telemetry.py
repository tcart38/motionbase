"""Reduce Codex JSONL in memory. Never log source references, cursors or media blocks."""
from datetime import datetime, timedelta
import json
import math
import re
import time


def gaps(duration, windows, modality):
    cursor, missing = 0, []
    for w in sorted(windows, key=lambda w: w["start_ms"]):
        if not w[modality] or not w["pagination_complete"]:
            continue
        if w["start_ms"] > cursor:
            missing.append(dict(start_ms=cursor, end_ms=w["start_ms"]))
        cursor = max(cursor, w["end_ms"])
    if cursor < duration:
        missing.append(dict(start_ms=cursor, end_ms=duration))
    return missing


def milliseconds(seconds):
    if type(seconds) in (float, int) and math.isfinite(seconds):
        return math.floor(seconds * 1000 + 0.5)


def metadata(result):
    data = result.get("structured_content") or result.get("structuredContent") or {}
    for block in result.get("content") or []:
        if block.get("type") == "text":
            try:
                obj = json.loads(block["text"])
                if isinstance(obj, dict):
                    return {**obj, **data}
            except (ValueError, KeyError):
                pass
            break
    return data


def unwrap(result):
    """Codex logs a reply over about 1 MB as one text block with its middle cut out. The first inner block survives."""
    blocks = result.get("content") or []
    text = blocks[0].get("text") if len(blocks) == 1 else None
    start = re.match(r'\s*\{\s*"content"\s*:\s*\[\s*', text) if isinstance(text, str) else None
    if start:
        try:
            return dict(result, content=[json.JSONDecoder().raw_decode(text, start.end())[0]]), True
        except ValueError:
            pass
    return result, False


def token_usage(raw):
    keys = ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens", "total_tokens")
    usage = {k: raw[k] for k in keys if type(raw.get(k)) is int and raw[k] >= 0}
    reasoning = raw.get("reasoning_output_tokens")
    if type(reasoning) is int and reasoning >= 0:
        usage["reasoning_tokens"] = reasoning
    if "input_tokens" in usage and "output_tokens" in usage:
        # Cached input and reasoning output are subsets, never charged twice.
        usage.setdefault("total_tokens", usage["input_tokens"] + usage["output_tokens"])
    return usage


def price(usage, prices):
    if prices is None or "input_tokens" not in usage or "output_tokens" not in usage:
        return None
    normal, cached, output = prices
    if "cached_input_tokens" not in usage and normal != cached:
        return None
    hit = usage.get("cached_input_tokens", 0)
    if hit <= usage["input_tokens"]:
        return ((usage["input_tokens"] - hit) * normal + hit * cached + usage["output_tokens"] * output) / 1e6


def total_usage(turns):
    # Keep a missing field unknown rather than silently counting it as zero.
    if not turns:
        return {}
    return {key: sum(t[key] for t in turns) for key in set.intersection(*(set(t) for t in turns))}


def reset_time(message):
    now = time.time()
    epoch = re.search(r"resets?_at\D{0,8}(\d{10})\b", message)
    if epoch:
        return int(epoch[1])
    # Ignore logging timestamps before the actual reset instruction.
    iso = re.search(r"(?:reset|try again|retry)[^\d]{0,20}(\d{4}-\d\d-\d\d[t ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:z|[+-]\d\d:\d\d)?)", message)
    if iso:
        try:
            return datetime.fromisoformat(iso[1].replace("z", "+00:00")).timestamp()
        except ValueError:
            pass
    delay = re.search(r"(?:retry.after|try again in|resets? in)[: =]*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?", message)
    if delay:
        return now + float(delay[1]) * {"ms": .001, "m": 60, "h": 3600, "d": 86400}.get(delay[2], 1)
    clock = re.search(r"(?:try again (?:at|on)|resets? (?:at|on)) "
                      r"([a-z]+ \d{1,2},? (?:\d{4},? )?)?(?:at )?(\d{1,2}:\d\d)\s*(am|pm)?", message)
    if clock:
        date, hour, period = clock.groups()
        today = datetime.fromtimestamp(now)
        stamp = ((date or "").replace(",", "") + hour + (period or ""))
        fmt = ""
        if date:
            fmt = ("%B" if len(date.split()[0]) > 3 else "%b") + " %d "
            if re.search(r"\d{4}", date):
                fmt += "%Y "
        try:
            reset = datetime.strptime(stamp, fmt + ("%I:%M%p" if period else "%H:%M"))
            if not date:
                reset = datetime.combine(today.date(), reset.time())
                if reset <= today:
                    reset += timedelta(days=1)
            elif reset.year == 1900:
                reset = reset.replace(year=today.year)
                if reset.month == 1 and today.month == 12:
                    reset = reset.replace(year=today.year + 1)
            return reset.timestamp()
        except ValueError:
            pass


class Telemetry:
    def __init__(self, clip, duration):
        self.clip = str(clip)
        self.duration = milliseconds(duration)
        self.tool_duration = self.has_audio = None
        self.sources = set()
        self.windows, self.cursors, self.audio_samples, self.requests, self.used = [], {}, [], [], {}
        self.failures, self.turns = [], []
        self.viewed = self.opaque = self.invalid = self.shortened = False
        self.provider_error = self.reset_at = self.thread_id = None

    def error(self, message):
        message = str(message).lower()
        if re.search(r"\b429\b|(?:usage|rate)[ _-]?limit(?!s)|quota|too many requests", message):
            self.provider_error = "rate_limit"
            self.reset_at = reset_time(message) or self.reset_at
        elif not self.provider_error:
            self.provider_error = "provider"

    def limits(self, limits):
        if not isinstance(limits, dict):
            return
        for window in [limits, *limits.values()]:
            if isinstance(window, dict) and (window.get("used_percent", 0) or 0) >= 100:
                reset = window.get("resets_at")
                if type(reset) in (int, float) and math.isfinite(reset):
                    self.reset_at = max(self.reset_at or 0, reset)

    def event(self, event):
        kind = event.get("type")
        if kind == "thread.started":
            self.thread_id = event.get("thread_id")
        self.limits(event.get("rate_limits"))
        if kind == "turn.completed":
            raw = event.get("usage") or {}
            usage = token_usage(raw)
            cost = raw.get("cost_usd", event.get("cost_usd"))
            if type(cost) in (int, float) and math.isfinite(cost) and cost >= 0:
                usage["cost_usd"] = cost
            self.turns.append(usage)
            return
        if kind in ("turn.failed", "error"):
            self.error(event)
            return
        if kind != "item.completed":
            return
        item = event.get("item") or {}
        # "video_understanding.video_view" from Codex apps; "mcp__server__video_view" elsewhere.
        tool = str(item.get("tool", "")).split("__")[-1].split(".")[-1]
        if item.get("type") != "mcp_tool_call" or tool not in ("get_metadata", "video_view"):
            return
        result = item.get("result") or {}
        if item.get("status") != "completed" or item.get("error") or result.get("isError"):
            self.error(item.get("error") or result.get("content", []))
            self.failures.append(tool + " failed")
            return
        result, shortened = unwrap(result)
        args, meta = item.get("arguments") or {}, metadata(result)
        if tool == "get_metadata":
            if args.get("path") != self.clip:
                self.invalid |= bool(args.get("path"))
                return
            if meta.get("source_ref"):
                self.sources.add(meta["source_ref"])
            self.tool_duration = milliseconds(meta.get("duration_seconds"))
            if type(meta.get("has_audio")) is bool:
                self.has_audio = meta["has_audio"]
            return
        ref = args.get("source_ref")
        if ref and self.sources and ref not in self.sources:
            self.invalid = True
            self.failures.append("Unexpected video source")
            return
        if not self.sources or not ref:
            self.opaque = True
        start, end = milliseconds(args.get("start", 0)), milliseconds(args.get("end"))
        modes, fps = args.get("modalities"), args.get("fps")
        if modes == []:
            return  # metadata-only, never a viewing
        self.viewed = True
        if start is None or end is None or not modes or not fps:
            self.opaque = True
            return
        if not 0 <= start < end or (self.duration and end > self.duration) or fps <= 0:
            self.invalid = True
            self.failures.append("Window outside original")
            return
        # Compare the window, not raw JSON: 0 vs 0.0 or an omitted default is the same request.
        key = (ref, start, end, float(fps), tuple(sorted(modes)),
               json.dumps({k: v for k, v in args.items()
                           if k not in ("cursor", "source_ref", "start", "end", "fps", "modalities")
                           and v is not None}, sort_keys=True))
        if args.get("cursor"):
            # A retried page reuses a cursor that was already consumed.
            previous = self.cursors.pop(args["cursor"], None) or self.used.get(args["cursor"])
            self.used[args["cursor"]] = previous
            if not previous or key != previous[0]:
                self.invalid = True
                self.failures.append("Cursor chain mismatch")
                return
            w = previous[1]
        else:
            detail = any(w["start_ms"] <= start and end <= w["end_ms"] for w in self.windows)
            w = dict(start_ms=start, end_ms=end, fps=fps, frames=False, audio=False,
                     pages=0, frame_count=0, pagination_complete=False, detail=detail)
            self.windows.append(w)
            self.requests.append(dict(w, frames="frames" in modes, audio="audio" in modes, pagination_complete=True))
        if shortened:  # The pages can be followed, the delivered frames and sound cannot be counted.
            self.opaque = self.shortened = True
        blocks = result.get("content") or []
        returned = meta.get("window_seconds")
        if returned and [milliseconds(x) for x in returned] != [start, end]:
            self.invalid = True
            self.failures.append("Returned window mismatch")
        count = sum(b.get("type") == "image" for b in blocks)
        if not shortened and "frame_count" in meta and meta["frame_count"] != count:
            self.invalid = True
            self.failures.append("Frame delivery mismatch")
        w["pages"] += 1
        w["frame_count"] += count
        w["frames"] = bool(w["frame_count"] and "frames" in modes)
        if "audio" in modes and any(b.get("type") == "audio" for b in blocks):
            w["audio"] = True
            for block in blocks:
                sample = re.fullmatch(r"Audio samples \[(\d+), (\d+)\) at (\d+) Hz\.", block.get("text", ""))
                if sample:
                    a, b, hz = map(int, sample.groups())
                    if hz > 0:
                        self.audio_samples.append(dict(start_ms=milliseconds(a / hz), end_ms=milliseconds(b / hz),
                                                       audio=True, pagination_complete=True))
        cursor = meta.get("next_cursor")
        if cursor:
            self.cursors[cursor] = (key, w)
        elif "next_cursor" in meta:
            w["pagination_complete"] = True
        else:
            # Some CLI versions omit result details or only return prose.
            self.opaque = True

    def coverage(self, report):
        duration = self.duration or self.tool_duration or report.get("duration_ms")
        if type(duration) is not int or duration <= 0:
            return None
        reported = report.get("windows") or []
        has_audio = self.has_audio if self.has_audio is not None else report.get("has_audio")
        audio = report.get("audio_status", "unknown")
        required = has_audio is True and audio != "unsupported"
        invalid = self.invalid or bool(self.cursors) or not self.viewed
        if self.cursors:
            self.failures.append("Unfinished pagination")
        if not self.viewed:
            self.failures.append("No confirmed video_view")
        if self.tool_duration and self.tool_duration != duration:
            self.failures.append("Duration mismatch")
            invalid = True
        if self.has_audio is not None and report and self.has_audio != report.get("has_audio"):
            self.failures.append("Audio metadata mismatch")
            invalid = True
        if report:
            invalid |= report.get("duration_ms") != duration or not reported
            invalid |= any(not 0 <= w["start_ms"] < w["end_ms"] <= duration
                           or w["pages"] < 1 or w["fps"] <= 0 or not w["pagination_complete"]
                           for w in reported)
            invalid |= bool(gaps(duration, reported, "frames"))
            invalid |= required and bool(gaps(duration, reported, "audio"))
        invalid |= (required and audio not in ("reviewed", "silent")) or (has_audio is False and audio != "absent")
        # Never let a complete model declaration override known incomplete tool calls.
        if self.requests:
            invalid |= bool(gaps(duration, self.requests, "frames"))
            invalid |= required and bool(gaps(duration, self.requests, "audio"))
        if self.windows and not self.opaque:
            invalid |= bool(gaps(duration, self.windows, "frames"))
            invalid |= required and bool(gaps(duration, self.windows, "audio"))
        measured = bool(self.windows and not self.opaque and self.tool_duration and self.has_audio is not None)
        use_cli = measured or not reported or bool(self.cursors)
        # A model can declare a window it never received (0 pages). It already marks the
        # record incomplete above; drop it so the server still accepts the failed result.
        windows = self.windows if use_cli else [
            w for w in reported
            if 0 <= w["start_ms"] < w["end_ms"] <= duration and w["pages"] > 0 and w["fps"] > 0]
        missing = gaps(duration, windows, "frames")
        audio_missing = gaps(duration, windows, "audio") if has_audio else []
        if required and self.audio_samples and not self.shortened:
            audio_missing = gaps(duration, self.audio_samples, "audio")
        incomplete = invalid or missing or (required and audio_missing) or not report
        verified = measured and audio != "unsupported"
        status = "incomplete" if incomplete else ("complete" if verified else "unverifiable")
        return dict(duration_ms=duration, has_audio=has_audio, audio_status=audio,
                    source="cli" if use_cli else "model", status=status, windows=windows,
                    failures=self.failures[:30], uncovered=missing, audio_uncovered=audio_missing)
