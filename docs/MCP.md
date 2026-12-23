# MotionBase MCP server

MotionBase speaks [MCP (Model Context Protocol)](https://modelcontextprotocol.io), so any MCP-capable AI tool or agent (Claude, Cursor, VS Code / Copilot, Windsurf, Gemini CLI, Codex, and others) gets native tools instead of hand-written HTTP calls, and sees video frames as images. It wraps the [Agent API](./AGENT_API.md). An agent can run a library end to end: look at and listen to clips, categorize in batches, import, de-duplicate, rename, merge, delete (always the soft kind) and restructure the taxonomy and folders. Catalog runs have their own progress and undo controls. Use a catalog-only token for video work.

## Getting started: just say "open the MotionBase MCP"

Connect the MCP once (see [Two ways to connect](#two-ways-to-connect)), then tell any agent "open the MotionBase MCP". The server's instructions tell the agent to call `motionbase_start_here` first. It reads the live library and returns a short numbered checklist, most urgent first, with the exact tool for each step:

- `120 videos (6.5 h) are not cataloged or queued... (tool: motionbase_catalog_start)`
- `Run #7 is active... (tool: motionbase_catalog_next)`

You can skip the UI: tell the agent "analyze all the videos that haven't been analyzed yet", "re-analyze my whole library" or "do catalog run 5", and it calls `motionbase_catalog_start`. Your request is the approval. The tool relies on the agent only calling it when you asked, so revoke or avoid tokens for agents you would not trust to spend model budget. It never resumes a run paused by a checkpoint or an administrator.

The checklist also reports setup gaps (no administrator, empty style guide, categories without descriptions or tags), paused runs, items awaiting human review, failed videos worth retrying and, for full-access tokens, failed import jobs. It lists only what the token can do and says so when nothing needs doing.

You don't need a connected agent just to tag videos: MotionBase can do that itself with an API key, your own AI server or the worker container. See [Tagging videos](CATALOG_WORKER.md).

## Full-video cataloging

Start with the [worker setup and operating procedure](CATALOG_WORKER.md) and the [catalog skill](../.agents/skills/motionbase-catalog/SKILL.md). An agent creates a run when you ask it to, then analyzes one leased original at a time. Creating a queue never starts inference. Video Understanding can upload originals to its provider. Check sharing permission before starting. Prepare the permanent guide with full access first. Catalog-only tokens can read it. To verify coverage use the instrumented worker with its default model `gpt-6.3-astra`. A model self-report stays unverifiable.

### Selection and checkpoints

1. The agent queues with `motionbase_catalog_start` (`file_ids`, `folder`, `limit` and more). Scripts can `POST /api/catalog` as an administrator, which adds `seed` and `stratify` for a sampled pilot, review thresholds, `quality.checkpoint_interval` and budgets. `POST /api/catalog/preview` shows the selection first. Images, missing files, trash and videos marked **Never tag with AI** cannot enter a queue.
2. A run keeps its selection fixed. Categories, aliases and the style guide are captured at creation. Workers claim selected videos in ID order.
3. With a Codex subscription use a token budget and leave the USD limit empty. For each category, **Settings → AI** decides what happens to a tag that does not exist yet: only use existing tags, ask, or create it.

### Catalog-only MCP

Create a **Tagging only** token in **Settings → AI**. The HTTP endpoint limits tool discovery and the Agent API enforces the same authorization for local bridges. A catalog-only token cannot directly propose on an arbitrary file or resume, pause or undo runs. It can start a run or draft with `motionbase_catalog_start`.

It sees `motionbase_start_here`, `motionbase_status`, `motionbase_taxonomy` and:

| MCP tool | Purpose |
|---|---|
| `motionbase_catalog_start` | Only when the user asks: create an active run (new videos by default, `exclude_completed: false` for everything) or approve a waiting draft with `run_id` |
| `motionbase_catalog_runs` | Without `run_id`: all runs with progress. With `run_id`: that run's audit and a page of files, without claiming. Optional `state`, `limit` and `after`; follow `next_after` until null |
| `motionbase_catalog_next` | Lease one original for an hour, including revision, analysis options and existing Moment ranges. Waiting means other leases are active. Use `recover: true` with `recover_file_id` for a particular stopped worker’s decision with the same token and owner |
| `motionbase_catalog_renew` | Extend the current lease by one hour |
| `motionbase_catalog_submit` | Preview and commit one atomic decision with tags, file name, AI description, coverage, usage and Moment drafts |

Download the original with one full GET and verify its byte length. Range requests and contact sheets cannot qualify. Cover all windows and cursor pages, including supported audio. Follow the [submission contract](AGENT_API.md#catalog-api). Inspect the dry run and echo its hash on commit. Keep URLs and leases private. A successful tool event alone cannot verify temporal coverage.

### Review, reconciliation and recovery

Everything a person does is on the **Review** page:

- **To review**: files nobody has confirmed, and videos with open AI suggestions. Uncheck what is wrong, edit the description and press **E**. For a suggestion close to an existing tag, **Use your tag instead** also remembers the alias. Suggestions stay here until someone accepts or dismisses them, even when the file is marked reviewed elsewhere.
- **Being tagged**: MotionBase's own queue, and runs a connected agent started, with **Pause** and **Resume**. Pause invalidates leases. A quality or budget checkpoint keeps the crossing decision and stops the rest; resuming resets quality counters.
- **Couldn't tag**: failed videos with the reason, **Try again** and **Never tag**. Earlier failure evidence stays in the report.
- **Tagged**: finished batches. **Undo** first says what will change. It removes tags the batch still owns, unused names it created, pristine Moment drafts, its descriptions, its file names (if nobody renamed the file since) and the review state it set. Tags, names, Moments and descriptions a person made, changed or accepted stay. **Accept several at once** previews and accepts every video whose tags all meet a minimum confidence. **Report** downloads the full audit of an agent's run.

Search finds published AI descriptions, accepted Moment descriptions and spoken words. A replaced file needs a new analysis; its old catalog tags are cleared and human tags stay. In a report, check `audit.queue_drained` separately from `audit.reconciled`: the second needs unchanged media, complete CLI-observed coverage, descriptions and no pending Moment decisions. Codex usage limits keep the lease and wait. See [recovery](CATALOG_WORKER.md#limits-cost-and-recovery).

## Tools

| Tool | What it does |
|---|---|
| `motionbase_start_here` | Call first: live checklist of what needs doing, with the tool for each step |
| `motionbase_status` | `section`: counts (default), backlog, health or activity |
| `motionbase_taxonomy` | Categories (with descriptions, single/multi), tags, folders, style guide. Read first |
| `motionbase_list_files` | List and search. Takes `fields`, `compact` (one line per video), `export: "csv"`, `page_size` up to 1000 and filters such as `has_source`, `uploader`, `duration_min` |
| `motionbase_get_file` | One video. `include` adds `moments`, `suggestions`, `transcript` or `url`, a short-lived link to the **original, whole file** (see [Getting the whole file](#getting-the-whole-file)) |
| `motionbase_search_moments` | Find named time ranges across videos |
| `motionbase_view_video` | One image of evenly spaced frames with timestamps; `start` / `end` zoom in, `count: 1` gives one large frame |
| `motionbase_update_files` | Tag, note, file, flag, mark reviewed, set source fields. `updates` for up to 500 videos all-or-nothing, or `filter` + `changes`. `dry_run` first |
| `motionbase_manage_files` | `delete` (Trash), `merge` duplicates into a keeper, `rename` on disk. Delete and merge need `confirm: true` |
| `motionbase_edit_library` | Create, rename, move, merge, delete and reorder categories, tags and folders; `set_style_guide` |
| `motionbase_import` | `urls` / `items`, pasted `text` or CSV, a server `folder`, or follow and retry a `job_id`. `dry_run` reports duplicates |
| `motionbase_find_duplicates` | Groups of the same content in the library, or the nearest videos to a `url`, `path` or `file_id` |
| `motionbase_undo` | Undo one of your own changes by `activity_id` |
| `motionbase_catalog_*` | Full-video cataloging, [above](#catalog-only-mcp) |

Leasing batches, standalone proposals, drafts and the metadata export are only in the [Agent API](AGENT_API.md).

## Two ways to connect

| | **URL (remote, streamable HTTP)** — recommended | **Local program (stdio)** |
|---|---|---|
| Where it runs | Inside MotionBase, at `http://HOST:PORT/mcp` | On the computer running your AI tool (the tool launches it) |
| Install | Nothing | Node 22+ and the `mcp/` folder (or run the copy in the Docker image over `docker exec` / SSH) |
| Auth | `Authorization: Bearer mb_...` header | `MOTIONBASE_TOKEN` environment variable |
| Works from | Any machine that can reach the server | The machine that runs the program (it calls MotionBase over HTTP) |
| Supported by | Remote-capable clients (Claude Code, Cursor, VS Code, Windsurf, Gemini CLI, ...) | Every MCP client, including local-only ones |

Both use the same tools and the same tokens (Settings > AI > create a token, shown once).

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

MCP has no video content type, and base64 inside a tool result is impractical for real clips, so MotionBase hands out a **link** instead. `motionbase_get_file` with `include: ["url"]` (`id`, optional `ttl_seconds`, 60 s to 7 days, default 1 h) returns a `resource_link` and JSON with `url`, `expires_at`, `size_bytes`, `mime_type`. The agent (or a service it drives, e.g. a model's Files API upload or a `video_read` bridge) fetches the URL with a plain `GET`; `Range` requests work, no `Authorization` header is needed.

- **Auth and expiry:** the link is an HMAC-signed `/dl/<id>/<name>?exp=...&sig=...` URL. It opens exactly one file until `exp`, then answers `410` (ask for a new link). A tampered link or another file's id gives `403`; a trashed or missing file gives `404`. The signing key is stored in the database (setting `download_link_secret`), so links survive restarts; deleting that setting revokes every outstanding link. Anyone holding a link can download that file, so treat it like a secret.
- **Reachability:** the URL must be reachable from where it is fetched. Set `PUBLIC_URL` (e.g. `https://motionbase.example.com`) on the server. Without it, links use the request address. Behind a proxy, [configure the proxy hop count](ACCOUNTS.md#security-notes) and overwrite forwarded headers at the edge. Links built from `localhost` or a LAN address only work for clients on that network, not for a cloud-hosted agent.
- **Limits:** the original file is served as is (no size cap or transcoding), so very large files are the fetching side's problem. Whether a model can take the file depends on the client and model: the link gives access, it does not make a client forward the video to the model.

## Try it

Ask your AI tool: "Triage my new MotionBase videos: read the taxonomy, then work through pending videos in batches of 8, dry-running each batch first."

## Importing videos

Claude can add videos two ways:

- **By URL:** `motionbase_import` with `urls`, a list of links. Recorded videos download one at a time and are tracked per item. Live streams and playlists are unsupported. Submitting the same URL again is safe (reported as `duplicate`).
- **From a folder on the server:** the server can only read its own filesystem, so mount your videos into the container (read-only is fine) at **`/import`** (or at any path listed in `IMPORT_ALLOWED_DIRS`, comma separated), then ask Claude to call `motionbase_import` with `folder`, e.g. `/import/MyClips`. Hidden folders under `MEDIA_DIR` are excluded. Files are copied into `MEDIA_DIR/imports/<folder>/` (`mode: "link"` hard-links instead when on the same filesystem). Alternatively mount the folder directly as `MEDIA_DIR` and use `motionbase_import` with `folder` on it (or just wait for the scan).

Folders outside `MEDIA_DIR` and the import locations are refused. Imported files show up as `pending`, ready to tag. Jobs are stored in the database and survive restarts. A job cut off by a restart comes back as `interrupted` (`retryable: true`); call `motionbase_import` with its `job_id` and `retry: true` to re-run only its interrupted items. Finished items are not repeated. Folder preparation, queued jobs, active jobs and retries share a limit of 10.

### Import, de-duplicate and enrich (LinkedIn and similar)

A safe loop for bringing a list of posts in without creating duplicates:

1. `motionbase_import` with `items: [{url, uploader, description, source_post_id}]` and `dry_run: true`. Poll `motionbase_import` with the `job_id`: each item says `would_import`, or `duplicate` with `duplicate_of` (file id), `duplicate_basis` and `similarity`, or `failed` (for example `error_code: "multi_video_post"`).
2. Run it again without `dry_run`. `on_duplicate: "enrich"` fills the existing video's empty source fields instead of skipping (reported with `activity_id`, undoable); `import_anyway` imports a second copy.
3. `motionbase_find_duplicates` settles copies that are already in the library (repeat while `complete` is false: fingerprints are computed on demand, 50 per call by default). With a `url`, `path` or `file_id` it compares that one video with the library.

Similarity is a perceptual hash of 5 frames: `0.97+` is the same footage (re-encoded, resized), `0.9+` is the default duplicate threshold, trimmed or cropped cuts score lower, so check `duration_diff` and look at both videos before deleting anything. Fingerprinting needs ffmpeg. Dry runs and comparing a URL download the video to `MEDIA_DIR/.import-tmp` and delete it again.

## Letting an agent run the library

### Safety model

- **Preview first.** Preview supported edits with `dry_run: true`. Destructive ones (`manage_files` delete and merge, merge and delete actions of `edit_library`, and `update_files` with a `filter` over 25 files) do nothing without `confirm: true`: the call returns the same preview with `needs_confirm: true`. Agents cannot purge: deleting only moves files to the Trash and nothing is removed from disk.
- **Activity-based undo.** Outside catalog runs, a reversible write returns an `activity_id` and appears in `motionbase_status` with `section: "activity"`. `motionbase_undo` reverses it (soft deletes, merges, renames on disk, taxonomy and folder edits, style guide, tags, notes, flags). A token can only undo its own changes; the user can revert any entry in the web UI. Reads are not logged.
- **System categories** (Aspect Ratio) cannot be changed by agents.

### Quick triage from pictures

1. `motionbase_taxonomy` for the categories, tags and style guide, then `motionbase_list_files` for pending files.
2. `motionbase_view_video` for each; zoom in with `start`/`end`, and add the transcript with `motionbase_get_file` for talking clips.
3. `motionbase_update_files` with `dry_run: true`, then for real. **When unsure, do not guess**: set `flag: {reason, confidence}` instead of `mark_reviewed`. Flagged files wait on the Review page (History shows the reason) and in `status: "flagged"` lists. A person marking the file reviewed clears the flag.

### Clean-up

- Duplicates: `motionbase_find_duplicates` -> check -> `motionbase_manage_files` with `action: "merge"` (keeper chosen for you via `suggested_keeper`).
- Taxonomy drift: `motionbase_taxonomy` -> `motionbase_edit_library` (merge `Comedie` into `Comedy`, move a tag to another category, reorder).
- Mass changes: `motionbase_update_files` with `filter` and `changes`, e.g. everything with `has_source: false` and `duration_max: 30`.
- `motionbase_status` with `section: "health"` lists files missing from disk, failed imports, files without thumbnails, unused tags and empty folders.

### Intake

`motionbase_import` with `text` takes pasted text (every http(s) URL found) or a CSV with a header (`url` or `link`, optional `uploader`/`author`, `description`/`caption`, `post_id`). Posts with several videos fail per item with `error_code: "multi_video_post"` by default; with `multi_video: "import_all"` every clip is imported and grouped as one entry (the same as the web UI).

### Speech-to-text

`motionbase_get_file` with `include: ["transcript"]` runs whisper **locally on the server**, so nothing leaves it. The Docker image bundles [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (CPU only) and the `base-q5_1` model (multilingual, about 60 MB), preconfigured through `WHISPER_CPP_BIN` and `WHISPER_MODEL`. Nothing to install. Transcripts are cached per file, so each clip is transcribed once.

Choosing the model (a build argument; any `ggml-<name>.bin` from the whisper.cpp model repository):

```bash
docker build --build-arg WHISPER_MODEL=small-q5_1 -t motionbase .   # more accurate, about 190 MB, slower
docker build --build-arg WHISPER_MODEL=tiny.en -t motionbase .       # fastest, English only, about 75 MB
docker build --build-arg WHISPER_MODEL=none -t motionbase .          # leave transcription out
```

Or keep the default image and mount your own model: `-v ./ggml-small.bin:/opt/whisper/model.bin:ro`, or point `WHISPER_MODEL` at another path.

Other backends for non-Docker installs (auto-detected when `WHISPER_CPP_BIN` is not set): `pip install faster-whisper` or `pip install openai-whisper`, with `WHISPER_MODEL` set to a model name such as `base` or `small`. (faster-whisper is not used in the Alpine-based image because its dependency ctranslate2 has no musl build.) `TRANSCRIBE_BACKEND` (`whisper.cpp`, `faster-whisper`, `whisper`) forces one, `TRANSCRIBE_MAX_SECONDS` (default 1800) caps the audio that is transcribed. Without a backend the tool answers `available: false` with these instructions, and clips with no audio stream are reported as `no_audio`.

## Moments (preview)
`motionbase_search_moments` finds time ranges inside clips (q words and moment_tags must all match one moment; the file filters only narrow the files) and `motionbase_get_file` with `include: ["moments"]` lists one video's moments. Both answer `moments_disabled` until an admin turns Moments on. See `docs/MOMENTS.md`.
