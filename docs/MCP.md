# MotionBase MCP server

MotionBase speaks [MCP (Model Context Protocol)](https://modelcontextprotocol.io), so any MCP-capable AI tool or agent (Claude, Cursor, VS Code / Copilot, Windsurf, Gemini CLI, Codex, and others) gets native tools instead of hand-written HTTP calls, and sees video frames as images. It wraps the [Agent API](./AGENT_API.md). An agent can run a library end to end: look at and listen to clips, categorize in batches, import, de-duplicate, rename, merge, delete (always the soft kind) and restructure the taxonomy and folders. Catalog runs have their own progress and undo controls. Use a catalog-only token for video work.

## Full-video cataloging

1. In **AI Catalog**, set category rules. Locked categories accept existing tags only. Suggest queues new names for human approval. Expand creates names directly. The rules apply across runs. Turn on **Require my confirmation** in Settings to review all additions here.
2. Create a run. The default pilot selects up to 50 videos by ID. Clear the limit for every video in scope. A run snapshots available videos and media revisions at creation, including individual clips in groups. It excludes stills, trash and missing files. New imports and replacements need another run.
3. In **Settings → Agent API**, create a **Video cataloging only** token. Connect the agent as below. The HTTP server lists only catalog tools, taxonomy and status for this token. The API enforces the same scope for local bridges. Full-access tokens retain the separate legacy editing tools.
4. Use the [MotionBase catalog skill](../.agents/skills/motionbase-catalog/SKILL.md) in the agent's workspace. Ask Codex to process the selected run ID. The agent needs network access to MotionBase, temporary file storage and a video understanding tool. An external video tool can upload originals for analysis. Check that the footage may be shared with the provider. Creating the queue alone never starts inference.
5. Watch progress in AI Catalog. Pausing invalidates open leases. Resume requeues unfinished items. Retry failures after correcting the issue. Finished means the queue drained. Check failed and review counts separately. The Inbox review state is independent.

| MCP tool | Purpose |
|---|---|
| `motionbase_catalog_runs` | List available runs with queue, review, failure and tag counts |
| `motionbase_catalog_next` | Lease one original video for an hour. Returns a private download link, metadata and existing tags, or a waiting, failed or finished status |
| `motionbase_catalog_renew` | Extend a lease during a long video |
| `motionbase_catalog_sequence` | Inspect a short interval in detail with 2–12 timed frames |
| `motionbase_catalog_submit` | Preview and apply additive decisions with model, evidence and outcome |

Download the original with a single full GET. Review all time windows with the video tool and include audio when present. Use failed without tags if the tool cannot inspect the video. The app checks a completed full HTTP response and the agent's explicit review declaration. Only the agent can attest to actual viewing. A range request, contact sheet or frame sequence alone cannot qualify. Keep lease URLs private. The provider may sample frames within each window.

Catalog runs preserve existing tags. Single-select conflicts go to review. **Undo run** removes links still owned by the run and unused tag names it created. It keeps human re-additions, subsequent notes and edited names. Suggestions and evidence remain in the run history.

### Quality and search

Each proposed tag carries its own model confidence from 0 to 1. These are subjective estimates. Below the run threshold (default 80%), the tag waits for a decision. Suggestions default to Skip. Select a decision for each and save. For a possible spelling variant, **Use … and remember** records a category-specific alias for later runs. The agent sees these mappings in the taxonomy. An explicit human alias is independent of undoing a run.

AI descriptions become searchable after the item reaches Cataloged. They are stored separately from captions and associated with the media revision. An undone run drops out of search and an older active description can resurface. Find the description and tag scores under **Player → Info**. The same panel can compare videos by palette and spatial layout or by the amount and location of movement. FFmpeg samples up to three short windows locally. Comparison indexes four clips per request while the panel stays open, caching by media revision. Similarity is approximate and independent of the agent's full-video review.

Runs pause after three consecutive failed clips or twenty automatically created tags by default. Change these limits when creating the run. The last complete decision is kept even if it crosses the limit. Other leases are invalidated. Check failed items or new names before pressing Resume. Retry failures separately. Resuming resets the checkpoint counters.

The remaining time estimate multiplies average claim-to-submission time for completed reviews by the queued and in-progress count. It assumes one worker. Token and cost projections use reported per-video means. If measured costs are unavailable, the optional USD per video rate is used. Leave it empty to show cost unavailable. Repeated attempts, audio processing, discounts and parallelism can affect actual bills and timing.

### Optional supervised Codex worker

Run the supervisor on a machine with Python 3.10+, a signed-in Codex CLI and the Video Understanding tools available to noninteractive sessions. Start with a single-video pilot to confirm that this host reports a successful video_view MCP event. The worker can incur usage charges and send originals to the video provider. It does not launch when you create a run.

Set MOTIONBASE_URL to the server origin without /mcp and supply MOTIONBASE_TOKEN through the host environment using a catalog-only token. From the checkout run the following command, replacing 1 with the selected run ID.

```sh
python3 scripts/catalog_worker.py 1 --owner studio-night --model gpt-6.3-astra
```

The supervisor calls MotionBase over MCP, downloads a temporary original, and starts a read-only ephemeral Codex process for each clip. Each session has a 25-minute timeout and one retry after a process failure. The supervisor checks the CLI event log for video_view and requires the review declaration. A CLI without the expected event format will record a failed review. Verify provider access and costs on the pilot before scaling up. The CLI reports token counts when available. The worker never estimates a dollar price from the model name.

Use distinct owner labels for concurrent workers. If interrupted, restart with the same owner and token to recover its open lease immediately. Completed items are skipped. Connection failures use bounded exponential backoff. Exhausted retries, a host shutdown or a checkpoint stop the worker. After a checkpoint, resume in the dashboard and restart the worker. For unattended use keep the worker host running. The supervisor does not install a system service.

## Tools

| Tool | What it does |
|---|---|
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
| `motionbase_rename_file` | Rename on disk and in the library |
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
| Install | Nothing | Node 20+ and the `mcp/` folder (or run the copy in the Docker image over `docker exec` / SSH) |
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

Web-based AI apps (ChatGPT, claude.ai) need a public HTTPS address. MotionBase has no login of its own beyond the agent tokens, so only expose it that way behind a reverse proxy you trust.

The endpoint is stateless (`POST /mcp`; `GET` and `DELETE` return 405). Each tool call is made with the caller's own token, so the activity log shows which token did what.

### Local program (stdio)

Clone the repo, `cd mcp && npm install`, then point your client at it:

```json
{ "mcpServers": { "motionbase": {
  "command": "node", "args": ["/path/to/motionbase/mcp/index.js"],
  "env": { "MOTIONBASE_URL": "http://HOST:3001", "MOTIONBASE_TOKEN": "mb_xxxxxxxx" } } } }
```

No clone: the same server ships in the Docker image at `/app/mcp`. Inside the container the URL is `http://localhost:3001`, so only the token is needed. Use as the client's stdio `command`:

```bash
docker exec -i -e MOTIONBASE_TOKEN=mb_xxxxxxxx motionbase node /app/mcp/index.js
ssh user@vm-host docker exec -i -e MOTIONBASE_TOKEN=mb_xxxxxxxx motionbase node /app/mcp/index.js   # MotionBase on another machine
```

Environment: `MOTIONBASE_URL` (default `http://localhost:3001`) and `MOTIONBASE_TOKEN` (required). Tests: `cd mcp && npm test`.

## Getting the whole file

MCP has no video content type, and base64 inside a tool result is impractical for real clips, so MotionBase hands out a **link** instead. `motionbase_get_file_url` (`id`, optional `ttl_seconds`, 60 s to 7 days, default 1 h) returns a `resource_link` and JSON with `url`, `expires_at`, `size_bytes`, `mime_type`. The agent (or a service it drives, e.g. a model's Files API upload or a `video_read` bridge) fetches the URL with a plain `GET`; `Range` requests work, no `Authorization` header is needed.

- **Auth and expiry:** the link is an HMAC-signed `/dl/<id>/<name>?exp=...&sig=...` URL. It opens exactly one file until `exp`, then answers `410` (ask for a new link). A tampered link or another file's id gives `403`; a trashed or missing file gives `404`. The signing key is stored in the database (setting `download_link_secret`), so links survive restarts; deleting that setting revokes every outstanding link. Anyone holding a link can download that file, so treat it like a secret.
- **Reachability:** the URL must be reachable from where it is fetched. Set `PUBLIC_URL` (e.g. `https://motionbase.example.com`) on the server. Without it the link uses the address the MCP client connected to: the `Host` header, or `X-Forwarded-Host` / `X-Forwarded-Proto` only when `TRUST_PROXY=1` is set (forwarded headers are ignored otherwise, since any client can send them). Links built from `localhost` or a LAN address only work for clients on that network, not for a cloud-hosted agent.
- **Limits:** the original file is served as is (no size cap or transcoding), so very large files are the fetching side's problem. Whether a model can take the file depends on the client and model: the link gives access, it does not make a client forward the video to the model.

## Try it

Ask your AI tool: "Triage my MotionBase inbox: read the taxonomy, then work through pending videos in batches of 8, dry-running each batch first."

## Importing videos

Claude can add videos two ways:

- **By URL:** `motionbase_import_urls` with a list of links. Videos download one at a time and are tracked per item. Submitting the same URL again is safe (reported as `duplicate`).
- **From a folder on the server:** the server can only read its own filesystem, so mount your videos into the container (read-only is fine) at **`/import`** (or at any path listed in `IMPORT_ALLOWED_DIRS`, comma separated), then ask Claude to call `motionbase_import_folder` with e.g. `/import/MyClips`. Files are copied into `MEDIA_DIR/imports/<folder>/` (`mode: "link"` hard-links instead when on the same filesystem). Alternatively mount the folder directly as `MEDIA_DIR` and use `motionbase_import_folder` on it (or just wait for the scan).

Folders outside `MEDIA_DIR` and the import locations are refused. Imported files show up as `pending`, ready to tag. Jobs are stored in the database and survive restarts. A job cut off by a restart comes back as `interrupted` (`retryable: true`); call `motionbase_import_job` with `retry: true` to re-run only its interrupted items. Finished items are not repeated.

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
