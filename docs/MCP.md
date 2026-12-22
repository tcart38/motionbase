# MotionBase MCP server

MotionBase speaks [MCP (Model Context Protocol)](https://modelcontextprotocol.io), so any MCP-capable AI tool or agent (Claude, Cursor, VS Code / Copilot, Windsurf, Gemini CLI, Codex, and others) gets native tools instead of hand-written HTTP calls, and sees video frames as images. It wraps the [Agent API](./AGENT_API.md). An agent can run a library end to end: look at and listen to clips, categorize in batches, import, de-duplicate, rename, merge, delete (always the soft kind) and restructure the taxonomy and folders. Catalog runs have their own progress and undo controls. Use a catalog-only token for video work.

## Getting started: just say "open the MotionBase MCP"

Connect the MCP once (see [Two ways to connect](#two-ways-to-connect)), then tell any agent "open the MotionBase MCP". The server's instructions tell the agent to call `motionbase_start_here` first. It reads the live library and returns a short numbered checklist, most urgent first, with the exact tool for each step:

1. `1. 120 videos (6.5 h) are not cataloged or queued... (tool: motionbase_catalog_draft_run)` is an agent step: it creates a **draft** run.
2. `2. Draft run #7 ... is ready` is an agent step: if you asked it to run, it starts the draft without asking for approval. Otherwise the draft stays paused and no budget is spent.

You can skip the UI: tell the agent "analyze all the videos that haven't been analyzed yet", "re-analyze my whole library" or "do catalog run 5", and it calls `motionbase_catalog_start`. Your request is the approval. The tool relies on the agent only calling it when you asked, so revoke or avoid tokens for agents you would not trust to spend model budget. It never resumes a run paused by a checkpoint or an administrator.

3. Once the run is active, the agent starts the worker (`python3 worker/catalog_worker.py --follow`) or claims videos itself.

It also reports setup gaps (no administrator, empty style guide, categories without descriptions or tags), runs paused at a checkpoint, items awaiting human review, failed videos worth retrying and, for full-access tokens, failed import jobs. It lists only what the token can do and says so when nothing needs doing. Catalog-only tokens get `motionbase_start_here`, `motionbase_catalog_backlog` and `motionbase_catalog_draft_run` too. A catalog-only token can fill the single open-draft slot, so the human should approve or undo a draft before the next one can be made.

For ongoing cataloging, `motionbase_catalog_backlog` counts videos with no done or review item at their current media revision (with total duration, how many already wait in a run and sample filenames). Set `CATALOG_AUTO_DRAFT_MIN=N` on the server to have a scan draft a run automatically once N videos are waiting and no run or draft is open. See [CATALOG_WORKER.md](CATALOG_WORKER.md#keeping-up-with-new-videos).

## Full-video cataloging

Start with the [worker setup and operating procedure](CATALOG_WORKER.md) and the [catalog skill](../.agents/skills/motionbase-catalog/SKILL.md). An administrator creates a run. An authorized agent analyzes one leased original at a time. Creating a queue never starts inference. Video Understanding can upload originals to its provider. Check sharing permission before starting. Prepare the permanent guide with full access first. Catalog-only tokens can read it. To verify coverage use the instrumented worker with its default model `gpt-6.3-astra`. A model self-report stays unverifiable.

### Selection and checkpoints

1. Use **Library → Catalog selected videos** for specific clip IDs, **Catalog filtered videos** for all matching clips across pages, or **AI Catalog → New run**. A selected group cover refers to its own ID. A filtered selection includes each matching member separately. Images, missing files and trash cannot enter the queue.
2. Preview the selected IDs, aggregate size, footage duration, previously analyzed IDs and exclusions. Unknown sizes or durations make the corresponding total unknown. A size or duration bound excludes files missing that measurement. Initial time and price estimates use previous completed reviews when available. A manual unit price can supply a planning estimate. The preview hash protects the selected revisions at creation. The queue then stays fixed.
3. **New run** has no sampling fields; send `limit`, `seed` and `stratify` to `POST /api/catalog` for a sampled pilot. Plain random sampling orders candidates by a seeded hash. Stratified sampling rotates through combinations of selected dimensions, taking one video per combination before a second. Duration boundaries are 10, 30, 60, 300 and 1200 seconds. Other dimensions use aspect ratio or orientation, source hostname or upload source, and the set of non-system category IDs. This favors variety. An identical seed and candidate metadata reproduce the sample. Workers claim selected videos in ID order.
4. To reuse the pilot, clear the limit, choose all videos and keep **Skip previously analyzed media revisions** checked. This excludes both done and awaiting-review analyses from non-undone runs. Resolve pending decisions in their original runs. For an inventory check, preview missing descriptions and missing Moment analysis separately with the skip checkbox cleared. A completed analysis with zero Moments counts. **New or replaced since this whole-library snapshot** compares against all available revisions at creation, including those outside the pilot. Legacy runs lack this baseline. Preview flags outstanding revisions in other runs. Queued, leased and retryable items stay in the original run, including while paused. Claims recheck overlaps. Review setup warnings before launch.
5. Leave **Propose Moments** on to collect useful ranges during that same viewing. It requires the existing Moments feature to be enabled. Proposals always require a human decision. The original caption stays separate. Leave **Require a coverage record** on. The server rejects known gaps, even on runs where records are optional.
6. With a Codex subscription use a token budget and leave the USD limit empty. Through the API you can configure review thresholds, new-name approval, attribution evidence, tag-count bounds, minimum evidence and description lengths, checkpoint cadence and budgets. Locked categories allow existing tags only. Suggest queues new names. Expand can create names unless the run requires approval. The global confirmation rule still takes precedence. No change to global rules is needed for a pilot. Categories, aliases and permanent style guide are captured at creation. The worker reads the live rules before each analysis and checks for changes before preview.

### Catalog-only MCP

Create a **Video cataloging only** token in **Settings → Agent API**. The HTTP endpoint limits tool discovery and the Agent API enforces the same authorization for local bridges. A catalog-only token cannot directly propose on an arbitrary file or resume, pause or undo runs. It can start a run or draft with `motionbase_catalog_start`.

| MCP tool | Purpose |
|---|---|
| `motionbase_start_here` | Call first. A prioritised checklist of what needs doing now, the exact next tool for each step and which steps need a human |
| `motionbase_catalog_backlog` | Read-only count, total duration and sample filenames of videos with no done or review item at their current revision, split into already queued and unqueued |
| `motionbase_catalog_draft_run` | Queue uncataloged videos as a paused **draft** run for later approval (in AI Catalog, or by asking an agent to start it). `exclude_completed` defaults to true. One open draft at a time. Accepts `name`, `scope`, `folder`, `file_ids`, `limit`, `min_duration`, `max_duration`, `max_bytes`, `generate_moments`, `require_coverage`, `token_budget` |
| `motionbase_catalog_start` | Only when the user asks: create an active run (new videos by default, `exclude_completed: false` for everything) or approve a draft with `run_id` |
| `motionbase_catalog_runs` | Select the exact authorized ID and check counts, run policies, usage, estimated remaining work, budgets and pauses |
| `motionbase_taxonomy` | Read current policies, aliases, category descriptions and style guide |
| `motionbase_catalog_report` | Read the audit and a page of files without claiming. Pass `run_id`, optional `state`, `limit` and `after`. Follow `next_after` until null |
| `motionbase_catalog_next` | Lease one original for an hour, including revision, analysis options and existing Moment ranges. Waiting means other leases are active. Use `recover: true` with `recover_file_id` for a particular stopped worker’s decision with the same token and owner |
| `motionbase_catalog_renew` | Extend the current lease by one hour |
| `motionbase_catalog_sequence` | Inspect a short supplemental interval with 2–12 frames |
| `motionbase_catalog_submit` | Preview and commit one atomic decision with tags, AI description, coverage, usage and human-review Moment drafts |

Download the original with one full GET and verify its byte length. Range requests and contact sheets cannot qualify. Cover all windows and cursor pages, including supported audio. Follow the [submission contract](AGENT_API.md#catalog-api). Inspect the dry run and echo its hash on commit. Keep URLs and leases private. A successful tool event alone cannot verify temporal coverage.

### Review, reconciliation and recovery

- In **AI Catalog**, inspect the tag suggestions, conflicts and quality warnings for each clip. Suggestions default to Skip. **Use … and remember** stores an explicit category alias. Resolve vocabulary before accepting associated Moments so newly approved names can become selectable. Edit or clear the AI description before saving. Published descriptions are revision-specific and editable. **Player → Info** also shows descriptions and scores. Its local FFmpeg similarity samples are independent of catalog coverage.
- Open **Bulk approval** and set the minimum confidence. Preview the affected clips, warnings, AI descriptions and new names grouped by frequency. Approval covers the entire run across pages. Every tag must be scored at or above the threshold. Conflicting, stale and unscored reviews stay pending. This does not approve Moments.
- Search published AI descriptions with Library search or `motionbase_list_files` using `search`. Accepted Moment descriptions also match when Moments are enabled. Use `motionbase_search_moments` with `q` for exact ranges. These search tools require full access.
- Filter by pending Moment decisions. **Review Moments** opens the clip and the existing proposal controls. Audition the range, edit title or bounds, select tags and accept or reject. See [Moments](MOMENTS.md). Overlap is allowed. A changed original needs a new analysis.
- Pause invalidates leases. A quality or budget checkpoint keeps the crossing decision and stops remaining work. Inspect failures, reported usage and quality before an administrator explicitly resumes. Resume resets quality counters. Budget fields are cumulative totals. An empty budget field disables that checkpoint. Use **Retry failures** only after correcting the cause. Prior failure evidence and usage stay in the audit. Rescan changed media and include it in a new run. Reconcile missing spend in **Resume** before increasing a budget. Codex usage limits keep the lease and wait automatically. See [interrupted-session recovery](CATALOG_WORKER.md#limits-cost-and-recovery).
- Open **Completion report** and download the JSON, or page through the read-only MCP report. Check `audit.queue_drained` separately from `audit.reconciled`. Reconciliation requires all snapshot items cataloged, unchanged media, complete CLI-observed coverage, searchable descriptions, requested Moment analysis and no pending Moment decisions. An unverifiable record remains visible even after human tag review. Review the current library aggregates across all runs, then check excluded, failed, pending and changed revisions against the original selection. Only the admin report contains the full exclusion list and creation snapshot. Restrict access to exported reports.
- A video whose decision finishes with tags applied (directly, or after approval here) is marked reviewed and leaves the Inbox. Videos waiting for approval, failed or flagged stay. With **Require my confirmation** on they stay as needs-review. Pending Moment suggestions remain in AI Catalog and the player.
- **Undo run** previews the current plan. Confirm only after checking the list. It resets the review state the run set (unless a person reviewed the video since), removes assignments still owned by the run, unused owned names and pristine pending Moment drafts. It hides generated descriptions from search, which can expose an earlier description. Human-edited descriptions, separately re-added tags, renamed or referenced names, remembered aliases, accepted or rejected Moments, edited drafts, source captions and notes survive. An unchanged human-approved whole-clip suggestion remains run-owned. A later catalog confirmation transfers ownership to that run. Replacing a video clears catalog assignments for the old revision and preserves independent human tags. Use the player for any separate change to an accepted Moment. Coverage, model evidence and decision history remain available. A stale plan must be previewed again.

## Tools

| Tool | What it does |
|---|---|
| `motionbase_start_here` | Call first: live checklist of what needs doing, with the tool for each step (see [Getting started](#getting-started-just-say-open-the-motionbase-mcp)) |
| `motionbase_status` | Counts of pending / needs-review / reviewed videos |
| `motionbase_taxonomy` | Categories (with descriptions, single/multi), tags, folders. Read first |
| `motionbase_list_files`, `motionbase_get_file` | Browse and inspect videos. `list_files` takes `fields`, `compact` (one line per video), `export: "csv"`, `page_size` up to 1000 and filters `has_source`, `uploader`, `source_post_id`, `duration_min`, `duration_max` |
| `motionbase_get_file_url` | Short-lived signed download link to the **original, whole file** (`resource_link` plus size, MIME type, expiry). See [Getting the whole file](#getting-the-whole-file) |
| `motionbase_view_contact_sheet` | One image of evenly spaced frames + timestamps |
| `motionbase_view_frame` | One full frame, for a closer look |
| `motionbase_claim_files`, `motionbase_release_files` | Lease batches so parallel agents don't overlap |
| `motionbase_import_urls` | Queue up to 500 URLs (yt-dlp) as a background job, optionally per item with `uploader`, `description`, `source_post_id`. `dry_run` reports `duplicate_of` per item (source URL / post id, or content match); `on_duplicate`: `skip`, `enrich`, `import_anyway` |
| `motionbase_find_duplicates` | Group videos already in the library that are the same content (perceptual hash of a few frames + duration) with a suggested keeper |
| `motionbase_match_candidates` | Given a `url`, a server `path` or a `file_id`, return the nearest library videos with similarity scores |
| `motionbase_import_folder` | Import a folder on the server (copy/link into the library, or just index if already inside it) |
| `motionbase_import_job` | Per-item status and errors of an import job (poll until `done`) |
| `motionbase_update_files` | Tag / note / file / mark reviewed and set `uploader`, `upload_source`, `source_url`, `description`, `source_post_id`; up to 500 at once, all-or-nothing, `dry_run` |
| `motionbase_create` | Create a category, tag or folder (idempotent) |
| `motionbase_recent_activity`, `motionbase_undo` | What agents changed; undo one of your own changes by `activity_id` |
| `motionbase_next_batch` | Claim the next batch **and** get taxonomy, style guide, examples and workflow rules in one call (`images: true` caps claims at six and returns an image or error for each) |
| `motionbase_style_guide` | Read or write the library's naming rules, stored in MotionBase |
| `motionbase_view_contact_sheet` with `start` / `end` | Zoom into a time range of a clip |
| `motionbase_get_transcript` | Speech-to-text of a clip from a local whisper (optional, cached) |
| `motionbase_delete_files` | Soft delete (Trash), needs `confirm: true` |
| `motionbase_rename_file` | Rename within the same directory. Supply a basename without a leading dot, `..`, slash, backslash or NUL. The 200-character limit includes the extension, which is preserved if omitted. |
| `motionbase_merge_files` | Fold duplicates into a keeper (tags, notes, source fields), needs `confirm: true` |
| `motionbase_edit_taxonomy` | Rename / update / move / merge / delete / reorder categories and tags |
| `motionbase_edit_folder` | Rename, move, delete folders |
| `motionbase_bulk_update` | Apply changes to everything matching a filter, `dry_run` count first |
| `motionbase_import_list` | Import from pasted text or a CSV |
| `motionbase_health`, `motionbase_export` | Health check; metadata backup (JSON/CSV) |

## Two ways to connect

| | **URL (remote, streamable HTTP)** — recommended | **Local program (stdio)** |
|---|---|---|
| Where it runs | Inside MotionBase, at `http://HOST:PORT/mcp` | On the computer running your AI tool (the tool launches it) |
| Install | Nothing | Node 22+ and the `mcp/` folder (or run the copy in the Docker image over `docker exec` / SSH) |
| Auth | `Authorization: Bearer mb_...` header | `MOTIONBASE_TOKEN` environment variable |
| Works from | Any machine that can reach the server | The machine that runs the program (it calls MotionBase over HTTP) |
| Supported by | Remote-capable clients (Claude Code, Cursor, VS Code, Windsurf, Gemini CLI, ...) | Every MCP client, including local-only ones |

Both use the same tools and the same tokens (Settings > Agent API > create a token, shown once).

### URL (recommended)

Generic config for clients that support remote MCP servers with headers (key and file names vary slightly by tool, e.g. `~/.cursor/mcp.json`, `.vscode/mcp.json`):

```json
{ "mcpServers": { "motionbase": {
  "url": "http://HOST:3001/mcp",
  "headers": { "Authorization": "Bearer mb_xxxxxxxx" } } } }
```

Claude Code:

```bash
claude mcp add --transport http motionbase http://HOST:3001/mcp --header "Authorization: Bearer mb_xxxxxxxx"
```

Clients that only launch local servers (e.g. Claude Desktop) can use the `mcp-remote` bridge (Node required):

```json
{ "mcpServers": { "motionbase": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "http://HOST:3001/mcp", "--allow-http", "--header", "Authorization: Bearer mb_xxxxxxxx"] } } }
```

Web-based AI apps (ChatGPT, claude.ai) need a public HTTPS address. MotionBase supports optional [account login](ACCOUNTS.md). With login off, anyone who can reach the web API can administer runs and mint tokens. Enable accounts before public exposure and use a trusted HTTPS reverse proxy. MCP always requires a bearer token.

The endpoint is stateless (`POST /mcp`; `GET` and `DELETE` return 405). Each tool call is made with the caller's own token, so the activity log shows which token did what.

### Local program (stdio)

Clone the repo, `cd mcp && npm install`, then point your client at it:

```json
{ "mcpServers": { "motionbase": {
  "command": "node", "args": ["/path/to/motionbase/mcp/stdio.js"],
  "env": { "MOTIONBASE_URL": "http://HOST:3001", "MOTIONBASE_TOKEN": "mb_xxxxxxxx" } } } }
```

No clone: the same server ships in the Docker image at `/app/mcp`. Inside the container the URL is `http://localhost:3001`, so only the token is needed. Use as the client's stdio `command`:

```bash
docker exec -i -e MOTIONBASE_TOKEN=mb_xxxxxxxx motionbase node /app/mcp/stdio.js
ssh user@vm-host docker exec -i -e MOTIONBASE_TOKEN=mb_xxxxxxxx motionbase node /app/mcp/stdio.js   # MotionBase on another machine
```

Environment: `MOTIONBASE_URL` (default `http://localhost:3001`) and `MOTIONBASE_TOKEN` (required). Tests: `cd mcp && npm test`.

## Getting the whole file

MCP has no video content type, and base64 inside a tool result is impractical for real clips, so MotionBase hands out a **link** instead. `motionbase_get_file_url` (`id`, optional `ttl_seconds`, 60 s to 7 days, default 1 h) returns a `resource_link` and JSON with `url`, `expires_at`, `size_bytes`, `mime_type`. The agent (or a service it drives, e.g. a model's Files API upload or a `video_read` bridge) fetches the URL with a plain `GET`; `Range` requests work, no `Authorization` header is needed.

- **Auth and expiry:** the link is an HMAC-signed `/dl/<id>/<name>?exp=...&sig=...` URL. It opens exactly one file until `exp`, then answers `410` (ask for a new link). A tampered link or another file's id gives `403`; a trashed or missing file gives `404`. The signing key is stored in the database (setting `download_link_secret`), so links survive restarts; deleting that setting revokes every outstanding link. Anyone holding a link can download that file, so treat it like a secret.
- **Reachability:** the URL must be reachable from where it is fetched. Set `PUBLIC_URL` (e.g. `https://motionbase.example.com`) on the server. Without it, links use the request address. Behind a proxy, [configure the proxy hop count](ACCOUNTS.md#security-notes) and overwrite forwarded headers at the edge. Links built from `localhost` or a LAN address only work for clients on that network, not for a cloud-hosted agent.
- **Limits:** the original file is served as is (no size cap or transcoding), so very large files are the fetching side's problem. Whether a model can take the file depends on the client and model: the link gives access, it does not make a client forward the video to the model.

## Try it

Ask your AI tool: "Triage my MotionBase inbox: read the taxonomy, then work through pending videos in batches of 8, dry-running each batch first."

## Importing videos

Claude can add videos two ways:

- **By URL:** `motionbase_import_urls` with a list of links. Recorded videos download one at a time and are tracked per item. Live streams and playlists are unsupported. Submitting the same URL again is safe (reported as `duplicate`).
- **From a folder on the server:** the server can only read its own filesystem, so mount your videos into the container (read-only is fine) at **`/import`** (or at any path listed in `IMPORT_ALLOWED_DIRS`, comma separated), then ask Claude to call `motionbase_import_folder` with e.g. `/import/MyClips`. Hidden folders under `MEDIA_DIR` are excluded. Files are copied into `MEDIA_DIR/imports/<folder>/` (`mode: "link"` hard-links instead when on the same filesystem). Alternatively mount the folder directly as `MEDIA_DIR` and use `motionbase_import_folder` on it (or just wait for the scan).

Folders outside `MEDIA_DIR` and the import locations are refused. Imported files show up as `pending`, ready to tag. Jobs are stored in the database and survive restarts. A job cut off by a restart comes back as `interrupted` (`retryable: true`); call `motionbase_import_job` with `retry: true` to re-run only its interrupted items. Finished items are not repeated. Folder preparation, queued jobs, active jobs and retries share a limit of 10.

### Import, de-duplicate and enrich (LinkedIn and similar)

A safe loop for bringing a list of posts in without creating duplicates:

1. `motionbase_import_urls` with `items: [{url, uploader, description, source_post_id}]` and `dry_run: true`. Poll `motionbase_import_job`: each item says `would_import`, or `duplicate` with `duplicate_of` (file id), `duplicate_basis` and `similarity`, or `failed` (for example `error_code: "multi_video_post"`).
2. Run it again without `dry_run`. `on_duplicate: "enrich"` fills the existing video's empty source fields instead of skipping (reported with `activity_id`, undoable); `import_anyway` imports a second copy.
3. `motionbase_find_duplicates` settles copies that are already in the library (repeat while `complete` is false: fingerprints are computed on demand, 50 per call by default). `motionbase_match_candidates` compares one URL or file with the library.

Similarity is a perceptual hash of 5 frames: `0.97+` is the same footage (re-encoded, resized), `0.9+` is the default duplicate threshold, trimmed or cropped cuts score lower, so check `duration_diff` and look at both videos before deleting anything. Fingerprinting needs ffmpeg. Dry runs and `match_candidates` with a URL download the video to `MEDIA_DIR/.import-tmp` and delete it again.

## Letting an agent run the library

### Safety model

- **Preview first.** Preview supported edits with `dry_run: true`. Destructive ones (`delete_files`, `merge_files`, merge/delete actions of `edit_taxonomy`, `edit_folder` delete, and `bulk_update` over 25 files) do nothing without `confirm: true`: the call returns the same preview with `needs_confirm: true`. Agents cannot purge: deleting only moves files to the Trash and nothing is removed from disk.
- **Activity-based undo.** Outside catalog runs, a reversible write returns an `activity_id` and appears in `motionbase_recent_activity`. `motionbase_undo` reverses it (soft deletes, merges, renames on disk, taxonomy and folder edits, style guide, tags, notes, flags). A token can only undo its own changes; the user can revert any entry in the web UI. Reads are not logged.
- **System categories** (Aspect Ratio) cannot be changed by agents.

### Legacy thumbnail triage for full-access tokens

1. `motionbase_style_guide` once, to set the conventions with the user (naming, when to create a tag).
2. `motionbase_next_batch` with `images: true`: files, taxonomy, style guide, a few reviewed examples and the rules, in one call.
3. Look closer when needed: `motionbase_view_contact_sheet` with `start`/`end`; `motionbase_get_transcript` for talking clips.
4. `motionbase_update_files` with `dry_run: true`, then for real. **When unsure, do not guess**: set `flag: {reason, confidence}` instead of `mark_reviewed`. Flagged files appear in the web UI's Inbox as waiting for a human (History shows the reason), in `status: "flagged"` lists and in `motionbase_health`. A person marking the file reviewed clears the flag.
5. Repeat `motionbase_next_batch`.

### Clean-up

- Duplicates: `motionbase_find_duplicates` -> check -> `motionbase_merge_files` (keeper chosen for you via `suggested_keeper`).
- Taxonomy drift: `motionbase_taxonomy` -> `motionbase_edit_taxonomy` (merge `Comedie` into `Comedy`, move a tag to another category, reorder).
- Mass changes: `motionbase_bulk_update` with a filter, e.g. everything with `has_source: false` and `duration_max: 30`.
- `motionbase_health` lists files missing from disk, failed imports, files without thumbnails, unused tags and empty folders; `motionbase_export` saves a metadata backup.

### Intake

`motionbase_import_list` takes pasted text (every http(s) URL found) or a CSV with a header (`url` or `link`, optional `uploader`/`author`, `description`/`caption`, `post_id`). Posts with several videos fail per item with `error_code: "multi_video_post"` by default; with `multi_video: "import_all"` every clip is imported and grouped as one entry (the same as the web UI).

### Speech-to-text

`motionbase_get_transcript` runs whisper **locally on the server**, so nothing leaves it. The Docker image bundles [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (CPU only) and the `base-q5_1` model (multilingual, about 60 MB), preconfigured through `WHISPER_CPP_BIN` and `WHISPER_MODEL`. Nothing to install. Transcripts are cached per file, so each clip is transcribed once.

Choosing the model (a build argument; any `ggml-<name>.bin` from the whisper.cpp model repository):

```bash
docker build --build-arg WHISPER_MODEL=small-q5_1 -t motionbase .   # more accurate, about 190 MB, slower
docker build --build-arg WHISPER_MODEL=tiny.en -t motionbase .       # fastest, English only, about 75 MB
docker build --build-arg WHISPER_MODEL=none -t motionbase .          # leave transcription out
```

Or keep the default image and mount your own model: `-v ./ggml-small.bin:/opt/whisper/model.bin:ro`, or point `WHISPER_MODEL` at another path.

Other backends for non-Docker installs (auto-detected when `WHISPER_CPP_BIN` is not set): `pip install faster-whisper` or `pip install openai-whisper`, with `WHISPER_MODEL` set to a model name such as `base` or `small`. (faster-whisper is not used in the Alpine-based image because its dependency ctranslate2 has no musl build.) `TRANSCRIBE_BACKEND` (`whisper.cpp`, `faster-whisper`, `whisper`) forces one, `TRANSCRIBE_MAX_SECONDS` (default 1800) caps the audio that is transcribed. Without a backend the tool answers `available: false` with these instructions, and clips with no audio stream are reported as `no_audio`.

## Moments (preview)
`motionbase_search_moments` finds time ranges inside clips (q words and moment_tags must all match one moment; the file filters only narrow the files) and `motionbase_get_moments` lists one video's moments. Both answer `moments_disabled` until an admin turns Moments on. See `docs/MOMENTS.md`.
