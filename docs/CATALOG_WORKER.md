# Tagging videos

Choose how under **Settings → AI**. Both ways add tags, a description, Moments (when they are on) and a clear file name, and both use the same queue, review and undo on the **Review** page. Nothing is sent anywhere until you choose one and ask for a video or turn on **Tag new videos automatically**, which only covers videos added from then on.

| | API key or your own AI server | Worker container |
| --- | --- | --- |
| Runs in | MotionBase itself, nothing to install | A second container |
| Pays with | An API key, or your own hardware | A subscription you already have |
| AI | Gemini, OpenAI, Claude, or any server that speaks the OpenAI format (Ollama, LM Studio, vLLM, OpenRouter) | The Codex, Claude or Gemini command line tool, or a command of your own |
| Looks at | Gemini: the whole video with sound. Others: up to 100 pictures plus the transcript | Codex: the whole video with sound. Others: pictures plus the transcript |

Pictures plus transcript is cheaper but can miss fast movement. MotionBase records which way was used and never claims the whole video was watched when it was not.

A media folder mounted read-only still gets tags, but files keep their names.

## The worker container

Image: `ghcr.io/tcart38/motionbase-worker:latest`. It needs no ports and no access to your media folder; it downloads one video at a time from MotionBase.

| Setting | Value |
| --- | --- |
| `MOTIONBASE_URL` | Address of MotionBase, such as `http://192.168.1.20:3006` |
| `MOTIONBASE_TOKEN` | A **Tagging only (worker)** token from **Settings → AI → Connected apps** |
| `WORKER_AI` | Optional: `codex` (default), `claude`, `gemini` or `command`. Used until you choose Codex or Claude under **Settings → AI** |
| `WORKER_MODEL` | Optional. The standard model when none is chosen under **Settings → AI**: `gpt-6.3-astra` for Codex, `sonnet` for Claude |
| `WORKER_EFFORT` | Optional, for Codex and Claude: `low` to `xhigh`, default `high`. **Settings → AI** wins here too |
| `WORKER_MAX_FRAMES` | Optional, pictures per video for everything but Codex, default 40 |
| `WORKER_COMMAND` | For `command`: a program that reads the prompt on standard input and prints one JSON object. `{model}` is replaced |
| `WORKER_NAME` | Optional, default `worker`. Give each worker its own when you run several |
| Path `/config` | A persistent folder. Holds the sign-in and unfinished answers |

**On Unraid:** Docker → **Add Container**, fill in the repository, add the variables above and a path from `/mnt/user/appdata/motionbase-worker` to `/config`, then Apply. No Compose needed.

**With Compose:** `MOTIONBASE_TOKEN=mb_... docker compose --profile worker up -d`

Then open **Settings → AI** and choose **Worker container**. The worker shows up there. Pick Codex or Claude, press **Sign in** and follow the steps: Codex gives you a code to enter on its page, Claude gives you a code to paste back. You can be signed in to both and switch at any time; a video already being tagged is finished first.

MotionBase only passes the link and the code along. The official Codex or Claude tool signs in inside the worker, and the sign-in stays in `/config`. Gemini, or signing in without the page: open the container's console and run `login gemini` (or `login codex`, `login claude`). Codex and Claude also accept the keys their own tools read from the environment.

Codex runs with its read-only sandbox. Docker usually blocks that sandbox inside a container, so shell commands Codex tries to run fail there, which is safe: tagging does not need them. Codex must have Video Understanding in noninteractive mode on your account. If it does not, videos land under **Couldn't tag** and you can switch to Claude, Gemini or an API key.

# Running the worker by hand

For supervised runs on an authorized host, for example a pilot with full coverage records. The commands below take a run ID created by an agent (`motionbase_catalog_start`) or `POST /api/catalog`.

## Keeping up with new videos

- **By itself.** Turn on **Tag new videos automatically**. The rest of this section is for runs made by connected agents.
- **Backlog.** `motionbase_status` with `section: "backlog"` (`GET /catalog/backlog`) shows how many videos have no done or review item at their current revision, and how many of those already wait in a run.
- **Ask an agent.** `motionbase_catalog_start` (`POST /catalog/start`) starts new videos, the whole library or a waiting draft when you ask for it in chat.
- **Auto draft (off by default).** Set `CATALOG_AUTO_DRAFT_MIN=N` in the server environment. After each scan or import, if at least N videos are uncataloged and unqueued and no run or draft has unfinished work, MotionBase creates a paused draft. It never starts it: press **Resume** under **Review → Being tagged**.
- **Follow mode.** `python3 worker/catalog_worker.py --follow --owner studio` takes no run ID. It works the oldest approved (active) run. When the queue drains it polls every `--follow-interval` seconds (default 60) for the next run an administrator approves, and Ctrl+C or SIGTERM stops it cleanly. Codex usage-limit waits, leases, recovery and budgets behave exactly as in a single run. A stop that needs an operator (`--max-videos`, a checkpoint, a budget, repeated provider failures, a session timeout) ends follow mode too, so restart it after checking. A paused or undone run is skipped. One follower per owner and server (a lock enforces it). `--max-runtime` bounds the whole session. Limit `--max-videos` and `--checkpoint` count per run.

## Worker setup

Queue creation only records a selection. Starting the worker can incur charges and transmit original videos to an external video service. Use an authorized host, a dedicated signed-in Codex installation, Python 3.10+ and a **Tagging only** token. Supply `MOTIONBASE_URL` (server origin without `/mcp`) and `MOTIONBASE_TOKEN` through the supervisor's environment. Keep tokens out of commands, shell history, logs and project files. Set `TMPDIR` to private storage with room for the largest original and working space.

Use a Codex CLI supporting [noninteractive JSONL, ephemeral sessions and structured output](https://developers.openai.com/codex/noninteractive). The worker starts the child in a separate temporary folder with read-only sandboxing, omits all `MOTIONBASE_*` variables, and uses `--ignore-user-config` by default. Confirm the selected account and model have Video Understanding in **noninteractive** mode. If the tool needs local configuration, use a dedicated OS account and Codex configuration with only Video Understanding enabled and pass `--use-video-config`. Keep unrelated integrations, hooks, credentials and files off the worker host. Read-only sandboxing still allows reads. A desktop plugin appearing in a chat does not guarantee CLI access.

## Recommended sequence

1. Queue one short, known video with audio. Enable Moment proposals and coverage records for that run. Choose an original whose upload is permitted. Set `RUN_ID` to that exact run's numeric ID. After authorization, run the following technical check.

   ```bash
   python3 worker/catalog_worker.py "$RUN_ID" --owner studio-check \
     --model gpt-6.3-astra --reasoning-effort high --max-videos 1 --retries 0
   ```

2. In the run's report, verify the description, beginning/middle/end evidence, tag confidences, Moment decisions, original duration, page counts, audio and frame coverage, and measured usage. Investigate missing tool events before scaling up. Check the actual model identifier supported by the account. The recorded name and effort are the requested CLI settings.
3. Create a separate 20-video run, excluding completed revisions, with Moment proposals. For a seeded, stratified sample or a persistent dashboard checkpoint, send `seed`, `stratify` and `quality.checkpoint_interval` to `POST /api/catalog`. Choose a token checkpoint using the technical check. Set `RUN_ID` to the **new** ID. Use the following starting configuration.

   ```bash
   python3 worker/catalog_worker.py "$RUN_ID" --owner studio-pilot \
     --model gpt-6.3-astra --reasoning-effort high --video-timeout 10800 \
     --download-timeout 1800 --max-videos 20 --max-runtime 28800 \
     --retries 1 --systemic-limit 2
   ```

4. Review each checkpoint before explicitly resuming a paused run under **Review → Being tagged**. Restart the same command after acknowledgement. Inspect the final report, resolve outstanding decisions and check changed media. Isolate unusually large or long originals for a supervised test before including them in an overnight run. A 66-minute video at 4 fps requests about 15,840 frames before detailed follow-ups. Provider upload limits, context limits, cadence and actual throughput can make a single session impractical. An incomplete review must remain failed.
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

Missing or replaced originals detected at claim use zero tokens and zero dollars. Rescan and include them in the next run. **Try again** only requeues retryable items. If a budget pauses on unknown usage, compare the report and retry history with provider records. Send only the verified missing amount for the affected decisions as `reconcile` with `POST /api/catalog/{id}/resume`. MotionBase records the adjustment in activity and counts it toward cumulative spend. Increasing the limit alone cannot repair missing data. If no dollar data exists, choose **Resume without a limit**.

A background thread renews the hour-long lease every 15 minutes during transfer and analysis. SIGINT or SIGTERM requests shutdown after the current video. After interruption, check the **Review** page, confirm the old worker has stopped, then restart with the same server, run, token, owner, model, effort and state directory. Never share a worker label across active processes. Recovery reclaims the owner's open lease. Committed items stay out of the queue. A private outbox under `--state-dir` (default `~/.local/state/motionbase-catalog`) holds the structured decision before commit. The worker validates it by preview through MCP first and retains pending work if transport or lease checks interrupt validation. Recovery may repeat the required full transfer for a newly leased original. It reuses a saved decision for that revision without another model viewing. Losing a session before a decision is saved can require a fresh analysis. Progress is recorded in `progress.jsonl`. Preserve the private state directory during recovery and remove stale local decisions only after reconciling them with the run report.

Blank AI descriptions are omitted. A submission field error appears in the worker log. The worker previews and records a failed decision with the original usage instead of replaying invalid fields. Unexpected preview changes stop the worker. To discard a saved decision after inspection, restart the same command with `--fail-saved FILE_ID`. It marks only the matching saved clip failed, retains its usage and stops without another viewing.

The worker checks for changes in naming rules, aliases and vocabulary before reusing a saved answer. If those rules changed, inspect the saved decision against the current taxonomy before manually submitting a fresh preview and commit through the catalog tools. Check the dashboard, vocabulary, provider access and current rules before restarting. Authorized reviewers can inspect the local decision without opening another inference session. Retry failed items from the dashboard only after correcting their cause. A drained queue can include failures, outstanding reviews and unverifiable coverage.
