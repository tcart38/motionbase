# Running a catalog worker

## First run

1. Scan the Library and fix missing originals. Check [account access](ACCOUNTS.md), seed tags and descriptions in Settings → Taxonomy and set category rules in AI Catalog. Set the style guide with a full-access token before switching to a **Video cataloging only** token. Enable Moments in Settings if wanted.
2. Prepare the [worker host](#worker-setup) and authorize sharing the selected originals and spending for this run. In **Library**, select one short clip with audio, choose **Catalog selected videos**, check the warnings and create the run.
3. Set `RUN_ID` to that run’s number. Run `python3 worker/catalog_worker.py "$RUN_ID" --owner studio-check --max-videos 1 --retries 0`. The default model is **GPT-6.3-Astra** (`gpt-6.3-astra`). Check video and audio coverage, usage and search results after approving the description.
4. Try the [20-clip pilot](#recommended-sequence): set **Stop after** to 20 and pass `--checkpoint 5` to the worker. For a Codex subscription, **use `--token-budget` and no USD budget**. Subscription events may omit cost. Review the results before creating the full run with **Stop after** empty. Leave **Re-analyze videos** unchecked. Launch with the new ID and a unique, stable owner.
5. Watch clips left and estimated hours for one worker. Inspect pauses before resuming. Preview bulk approval, review remaining clips and Moments individually, then check the completion report for failures and changed files.

## New videos

1. Scan or import, then resolve outstanding work in existing runs. A queue stays fixed after creation.
2. In **New run**, keep **Whole library**, leave **Re-analyze videos** unchecked and **Stop after** empty. This includes replacements and clips missed by a pilot.
3. Check exclusions and warnings, authorize the selection and create a new run. Start the worker with its ID, then review and reconcile as above.

## Keeping up with new videos

- **Backlog.** `motionbase_catalog_backlog` (`GET /catalog/backlog`) shows how many videos have no done or review item at their current revision, and how many of those already wait in a run.
- **Draft a run.** An agent calls `motionbase_catalog_draft_run`. It skips already analyzed and already queued clips and creates a **draft**: a paused run that never starts by itself. An administrator approves it in **AI Catalog**, or asks their agent to run it.
- **Ask an agent.** `motionbase_catalog_start` (`POST /catalog/start`) starts new videos, the whole library or a draft when you ask for it in chat. Only one draft may be open.
- **Auto draft (off by default).** Set `CATALOG_AUTO_DRAFT_MIN=N` in the server environment. After each scan or import, if at least N videos are uncataloged and unqueued and no run or draft has unfinished work, MotionBase creates a draft named "Uncataloged videos <date>". It never starts it. Leave it unset or `0` to turn it off.
- **Follow mode.** `python3 worker/catalog_worker.py --follow --owner studio` takes no run ID. It works the oldest approved (active) run. When the queue drains it polls every `--follow-interval` seconds (default 60) for the next run an administrator approves, and Ctrl+C or SIGTERM stops it cleanly. Codex usage-limit waits, leases, recovery and budgets behave exactly as in a single run. A stop that needs an operator (`--max-videos`, a checkpoint, a budget, repeated provider failures, a session timeout) ends follow mode too, so restart it after checking. A paused or undone run is skipped. One follower per owner and server (a lock enforces it). `--max-runtime` bounds the whole session. Limit `--max-videos` and `--checkpoint` count per run.

## Worker setup

Queue creation only records a selection. Starting the worker can incur charges and transmit original videos to an external video service. Use an authorized host, a dedicated signed-in Codex installation, Python 3.10+ and a **Video cataloging only** token. Supply `MOTIONBASE_URL` (server origin without `/mcp`) and `MOTIONBASE_TOKEN` through the supervisor's environment. Keep tokens out of commands, shell history, logs and project files. Set `TMPDIR` to private storage with room for the largest original and working space.

Use a Codex CLI supporting [noninteractive JSONL, ephemeral sessions and structured output](https://developers.openai.com/codex/noninteractive). The worker starts the child in a separate temporary folder with read-only sandboxing, omits all `MOTIONBASE_*` variables, and uses `--ignore-user-config` by default. Confirm the selected account and model have Video Understanding in **noninteractive** mode. If the tool needs local configuration, use a dedicated OS account and Codex configuration with only Video Understanding enabled and pass `--use-video-config`. Keep unrelated integrations, hooks, credentials and files off the worker host. Read-only sandboxing still allows reads. A desktop plugin appearing in a chat does not guarantee CLI access.

## Recommended sequence

1. Queue one short, known video with audio. Enable Moment proposals and coverage records for that run. Choose an original whose upload is permitted. Set `RUN_ID` to that exact run's numeric ID. After authorization, run the following technical check.

   ```bash
   python3 worker/catalog_worker.py "$RUN_ID" --owner studio-check \
     --model gpt-6.3-astra --reasoning-effort high --max-videos 1 --retries 0
   ```

2. In AI Catalog, verify the description, beginning/middle/end evidence, tag confidences, Moment decisions, original duration, page counts, audio and frame coverage, and measured usage. Investigate missing tool events before scaling up. Check the actual model identifier supported by the account. The recorded name and effort are the requested CLI settings.
3. Create a separate 20-video run, excluding completed revisions, with Moment proposals. For a seeded, stratified sample or a persistent dashboard checkpoint, send `seed`, `stratify` and `quality.checkpoint_interval` to `POST /api/catalog`; the form has no such fields. Choose a token checkpoint using the technical check. Set `RUN_ID` to the **new** ID. Use the following starting configuration.

   ```bash
   python3 worker/catalog_worker.py "$RUN_ID" --owner studio-pilot \
     --model gpt-6.3-astra --reasoning-effort high --video-timeout 10800 \
     --download-timeout 1800 --max-videos 20 --max-runtime 28800 \
     --retries 1 --systemic-limit 2
   ```

4. Review each checkpoint before explicitly resuming a paused run in AI Catalog. Restart the same command after acknowledgement. Inspect the final report, resolve outstanding decisions and check changed media. Isolate unusually large or long originals for a supervised test before including them in an overnight run. A 66-minute video at 4 fps requests about 15,840 frames before detailed follow-ups. Provider upload limits, context limits, cadence and actual throughput can make a single session impractical. An incomplete review must remain failed.
5. For a full run, exclude successfully cataloged revisions to carry the pilot forward. Set `RUN_ID` to the full run, choose a stable distinct owner, remove `--max-videos 20` and tune the run checkpoint and timeout from observations. Keep an explicit session runtime and measured budget. Never configure a scheduler to relaunch automatically after stop or resume a quality pause.

## Limits, cost and recovery

| Setting | Behavior |
| --- | --- |
| `--video-timeout` | Seconds for one video including download and ordinary retry backoff, default 10800. A provider limit resets this timer after the wait. |
| `--download-timeout` | Seconds for one full GET, default 1800. Each blocking network read also has an inactivity timeout of at most 120 seconds. |
| `--retries` | Additional attempts for transient downloads and provider failures, default 1. Usage and rate limits wait separately and never consume this allowance. |
| `--systemic-limit` | Stop after this many consecutive video, schema, provider, timeout or transfer failures, default 2. |
| `--max-videos`, `--max-runtime` | Session limits in videos and seconds. Outstanding network calls and final submission can extend wall time. |
| `--checkpoint N` | Stop this session for manual inspection after N videos. Configure a dashboard run checkpoint to pause all workers persistently. |
| `--token-budget`, `--cost-budget` | Session checkpoints in tokens and USD. The worker also checks remaining run budgets and stops when tracking a configured metric becomes impossible. |
| `--input-price`, `--cached-input-price`, `--output-price` | Supply all three USD rates per million tokens for this model or omit all. |

The [Codex JSONL event definition](https://raw.githubusercontent.com/openai/codex/main/codex-rs/exec/src/exec_events.rs) exposes per-turn usage in `turn.completed`. Input includes cache hits. Output includes reasoning. Retry usage is included in totals when measured. Unmeasured attempts are counted separately. API-equivalent estimates use uncached input times its rate, plus cached input and output times their respective rates, divided by one million. Estimates exclude additional service charges and pricing tiers. Standard subscription events may omit dollar cost entirely. Only a numeric reported cost is sent as `cost_usd`. A failed transfer before launching a model incurs zero model tokens. Set provider-side billing limits when available. Usage may arrive only after a session ends, failed or interrupted calls can go unmetered, and concurrent workers may cross a checkpoint together. Session budgets reset on process restart.

The worker streams CLI events into a compact record. It checks `item.completed` MCP calls for the original path, returned source reference, start and end times, frames, audio, matching cursors and final page. A synthetic video check confirmed JSON in the first text block of `video_view`, followed by image and audio blocks. Requested fps is distinct from actual image count. A silent track needs an audio review. No track is recorded separately. CLI-observed coverage measures tool delivery, without proving human-like attention or authenticating client claims on the server. A successful tool event with insufficient telemetry can only support an **unverifiable** model report. Missing successful viewing events, known gaps, incomplete cursors and required missing audio fail the review. Raw event streams and media payloads are excluded from the journal.

On a Codex usage limit or HTTP 429 the worker logs `usage_limit`, keeps renewing the lease and retries the same clip after the reset. It checks CLI output and the matching session log when available. Without a usable reset it tries every 15 minutes, and fails the clip after three such waits. Waiting counts toward `--max-runtime` and stays out of failure counts and processing estimates. A runtime limit, shutdown, lost lease or budget stop still stops the worker. Check the run before restarting. Multiple workers can share a run with distinct owners and tokens. A pause invalidates all their leases.

Missing or replaced originals detected at claim use zero tokens and zero dollars. Rescan and include them in the next run. **Retry failures** only requeues retryable items. If a budget pauses on unknown usage, compare the report and retry history with provider records. Under **Resume**, enter only the verified missing amount for the affected decisions. MotionBase records the adjustment in activity and counts it toward cumulative spend. Increasing the limit alone cannot repair missing data. If no dollar data exists, clear the USD budget and set a token budget.

A background thread renews the hour-long lease every 15 minutes during transfer and analysis. SIGINT or SIGTERM requests shutdown after the current video. After interruption, check AI Catalog, confirm the old worker has stopped, then restart with the same server, run, token, owner, model, effort and state directory. Never share a worker label across active processes. Recovery reclaims the owner's open lease. Committed items stay out of the queue. A private outbox under `--state-dir` (default `~/.local/state/motionbase-catalog`) holds the structured decision before commit. The worker validates it by preview through MCP first and retains pending work if transport or lease checks interrupt validation. Recovery may repeat the required full transfer for a newly leased original. It reuses a saved decision for that revision without another model viewing. Losing a session before a decision is saved can require a fresh analysis. Progress is recorded in `progress.jsonl`. Preserve the private state directory during recovery and remove stale local decisions only after reconciling them with the run report.

Blank AI descriptions are omitted. A submission field error appears in the worker log. The worker previews and records a failed decision with the original usage instead of replaying invalid fields. Unexpected preview changes stop the worker. To discard a saved decision after inspection, restart the same command with `--fail-saved FILE_ID`. It marks only the matching saved clip failed, retains its usage and stops without another viewing.

The worker checks for changes in naming rules, aliases and vocabulary before reusing a saved answer. If those rules changed, inspect the saved decision against the current taxonomy before manually submitting a fresh preview and commit through the catalog tools. Check the dashboard, vocabulary, provider access and current rules before restarting. Authorized reviewers can inspect the local decision without opening another inference session. Retry failed items from the dashboard only after correcting their cause. A drained queue can include failures, outstanding reviews and unverifiable coverage.
