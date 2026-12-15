# Running a catalog worker

Queue creation only records a selection. Starting the worker can incur charges and transmit original videos to an external video service. Use an authorized host, a dedicated signed-in Codex installation, Python 3.10+ and a **Video cataloging only** token. Supply `MOTIONBASE_URL` (server origin without `/mcp`) and `MOTIONBASE_TOKEN` through the supervisor's environment. Keep tokens out of commands, shell history, logs and project files. Set `TMPDIR` to private storage with room for the largest original and working space.

Use a Codex CLI supporting [noninteractive JSONL, ephemeral sessions and structured output](https://developers.openai.com/codex/noninteractive). The worker starts the child in a separate temporary folder with read-only sandboxing, omits all `MOTIONBASE_*` variables, and uses `--ignore-user-config` by default. Confirm the selected account and model have Video Understanding in **noninteractive** mode. If the tool needs local configuration, use a dedicated OS account and Codex configuration with only Video Understanding enabled and pass `--use-video-config`. Keep unrelated integrations, hooks, credentials and files off the worker host. Read-only sandboxing still allows reads. A desktop plugin appearing in a chat does not guarantee CLI access.

## Recommended sequence

1. Queue one short, known video with audio. Enable Moment proposals and coverage records for that run. Choose an original whose upload is permitted. Set `RUN_ID` to that exact run's numeric ID. After authorization, run the following technical check.

   ```bash
   python3 scripts/catalog_worker.py "$RUN_ID" --owner studio-check \
     --model gpt-6.3-astra --reasoning-effort high --max-videos 1 --retries 0
   ```

2. In AI Catalog, verify the description, beginning/middle/end evidence, tag confidences, Moment decisions, original duration, page counts, audio and frame coverage, and measured usage. Investigate missing tool events before scaling up. Check the actual model identifier supported by the account. The recorded name and effort are the requested CLI settings.
3. Create a separate seeded, stratified 20-video run, excluding completed revisions. Enable Moment proposals, coverage and approval for new names. Set the run checkpoint to five reviews. Choose a run token or cost checkpoint from the technical check. Set `RUN_ID` to the **new** ID. Use the following starting configuration.

   ```bash
   python3 scripts/catalog_worker.py "$RUN_ID" --owner studio-pilot \
     --model gpt-6.3-astra --reasoning-effort high --video-timeout 10800 \
     --download-timeout 1800 --max-videos 20 --max-runtime 28800 \
     --retries 1 --systemic-limit 2
   ```

4. Review each checkpoint before explicitly resuming a paused run in AI Catalog. Restart the same command after acknowledgement. Inspect the final report, resolve outstanding decisions and check changed media. Isolate unusually large or long originals for a supervised test before including them in an overnight run. A 66-minute video at 4 fps requests about 15,840 frames before detailed follow-ups. Provider upload limits, context limits, cadence and actual throughput can make a single session impractical. An incomplete review must remain failed.
5. For a full run, exclude successfully cataloged revisions to carry the pilot forward. Set `RUN_ID` to the full run, choose a stable distinct owner, remove `--max-videos 20` and tune the run checkpoint and timeout from observations. Keep an explicit session runtime and measured budget. Never configure a scheduler to relaunch automatically after stop or resume a quality pause.

## Limits, cost and recovery

| Setting | Behavior |
| --- | --- |
| `--video-timeout` | Seconds for one video including download and retry backoff, default 10800. |
| `--download-timeout` | Seconds for one full GET, default 1800. Each blocking network read also has an inactivity timeout of at most 120 seconds. |
| `--retries` | Additional attempts for transient downloads and provider failures, default 1. Rate limit retries wait longer. |
| `--systemic-limit` | Stop after this many consecutive video, schema, provider, timeout or transfer failures, default 2. |
| `--max-videos`, `--max-runtime` | Session limits in videos and seconds. Outstanding network calls and final submission can extend wall time. |
| `--checkpoint N` | Stop this session for manual inspection after N videos. Configure a dashboard run checkpoint to pause all workers persistently. |
| `--token-budget`, `--cost-budget` | Session checkpoints in tokens and USD. The worker also checks remaining run budgets and stops when tracking a configured metric becomes impossible. |
| `--input-price`, `--cached-input-price`, `--output-price` | Supply all three USD rates per million tokens for this model or omit all. |

The [Codex JSONL event definition](https://raw.githubusercontent.com/openai/codex/main/codex-rs/exec/src/exec_events.rs) exposes per-turn usage in `turn.completed`. Input includes cache hits. Output includes reasoning. Retry usage is included in totals when measured. Unmeasured attempts are counted separately. API-equivalent estimates use uncached input times its rate, plus cached input and output times their respective rates, divided by one million. Estimates exclude additional service charges and pricing tiers. Standard subscription events may omit dollar cost entirely. Only a numeric reported cost is sent as `cost_usd`. A failed transfer before launching a model incurs zero model tokens. Set provider-side billing limits when available. Usage may arrive only after a session ends, failed or interrupted calls can go unmetered, and concurrent workers may cross a checkpoint together. Session budgets reset on process restart.

The worker streams CLI events into a compact record. It checks `item.completed` MCP calls for the original path, returned source reference, start and end times, frames, audio, matching cursors and final page. A synthetic video check confirmed JSON in the first text block of `video_view`, followed by image and audio blocks. Requested fps is distinct from actual image count. A silent track needs an audio review. No track is recorded separately. CLI-observed coverage measures tool delivery, without proving human-like attention or authenticating client claims on the server. A successful tool event with insufficient telemetry can only support an **unverifiable** model report. Missing successful viewing events, known gaps, incomplete cursors and required missing audio fail the review. Raw event streams and media payloads are excluded from the journal.

A background thread renews the hour-long lease every 15 minutes during transfer and analysis. SIGINT or SIGTERM requests shutdown after the current video. After interruption, check AI Catalog, confirm the old worker has stopped, then restart with the same server, run, token, owner, model, effort and state directory. Never share a worker label across active processes. Recovery reclaims the owner's open lease. Committed items stay out of the queue. A private outbox under `--state-dir` (default `~/.local/state/motionbase-catalog`) holds the structured decision before preview and commit. Recovery may repeat the required full transfer for a newly leased original. It reuses a saved decision for that revision without another model viewing. Losing a session before a decision is saved can require a fresh analysis. Progress is recorded in `progress.jsonl`. Preserve the private state directory during recovery and remove stale local decisions only after reconciling them with the run report.

A rejected or surprising preview stops submission. The worker checks for changes in naming rules, aliases and vocabulary before reusing a saved answer. If those rules changed, inspect the saved decision against the current taxonomy before manually submitting a fresh preview and commit through the catalog tools. Check the dashboard, vocabulary, provider access and current rules before restarting. Authorized reviewers can inspect the local decision without opening another inference session. Retry failed items from the dashboard only after correcting their cause. A drained queue can include failures, outstanding reviews and unverifiable coverage.
