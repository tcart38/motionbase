# MotionBase Agent API

A token-authenticated HTTP API that lets an AI agent (Claude, ChatGPT, Gemini, Cursor, a script, anything that can send HTTP) triage a MotionBase library: look at what is waiting, view frames of each clip, then tag, file, annotate and mark items reviewed. Machine-readable description: [`openapi.json`](./openapi.json), also served at `GET /api/agent/v1/openapi.json`.

Base URL: `http://<host>:<port>/api/agent/v1`

## Safety model

- **Tokens.** Create one per agent in the UI (Settings > Agent API) or via `POST /api/tokens`. The `mb_...` token is shown **once**; only its SHA-256 hash is stored. Revoke with `DELETE /api/tokens/{id}`. With [accounts](ACCOUNTS.md) turned on, a token belongs to the user who created it (users see and revoke their own, admins see everyone's) and stops working while that user is disabled. Alternatively set the `AGENT_API_TOKEN` environment variable for a single static token (reported as agent `env`).
- **Login is optional.** With it off (the default), `/api/tokens`, `/api/activity` and the web UI API have no authentication, so anyone who can reach the port can mint tokens. Run MotionBase on a trusted network, or turn on [accounts](ACCOUNTS.md) and use an HTTPS reverse proxy. The Agent API itself always needs a bearer token and is not affected by browser logins.
- **Attribution.** Agent changes appear in each file's History as `<token name> (agent)` and are attributed to the token's owner (the env token `AGENT_API_TOKEN` has no owner). Files added by people show an `uploader`.
- **Agents cannot touch system categories** (currently "Aspect Ratio"); such tags are preserved and any attempt to add/remove them is rejected.
- **Atomic bulk writes.** Up to 500 updates per request. Every item is validated first; if any fails, nothing is applied and the response is `422` with per-item errors. `dry_run: true` returns exactly what would change and writes nothing.
- **Undo.** Legacy batch changes are recorded in the activity log with before/after snapshots. Revert from the UI or `POST /api/activity/{id}/revert`. Reverting restores the affected files to their earlier state (tags, notes, folder, favorite, review state); a stale snapshot returns 409 to preserve later edits. Catalog runs use their own selective undo.
- **Provenance.** Tags added through the API are stored with `source: "agent"` (UI tags are `"user"`, automatic aspect-ratio tags `"system"`), so the UI can show an AI badge and filter by it.
- **Confirmation mode.** The setting `agent_requires_confirmation` (default `false`; `PUT /api/settings {"agent_requires_confirmation": true}`) controls what `mark_reviewed` does. Off: the file is marked reviewed and leaves the Inbox. On: only `agent_reviewed_at` is stamped; the file has status `needs_review` and stays in the Inbox until a person confirms it. A catalog decision that finishes as `done` with tags applied (at submit, or after approval in AI Catalog) is marked the same way, without `mark_reviewed`. Flagged and already reviewed files are left alone.

## Conventions

- JSON in and out; send `Content-Type: application/json`.
- Auth: `Authorization: Bearer mb_...` on everything except `GET /` and `GET /openapi.json`.
- Errors: `{"error": "message"}` with a 4xx/5xx status. Validation failures of batch writes: `422 {"error": "...", "errors": [{"index": 0, "file_id": 12, "errors": ["..."]}]}`.
- Timestamps are UTC (`YYYY-MM-DD HH:MM:SS` from SQLite, ISO-8601 for leases).
- Pagination: `limit` (max 1000; `page_size` is an alias) and an opaque-ish `cursor` (the `next_cursor` of the previous page; ordered by file id ascending). `next_cursor` is `null` on the last page.
- Review `status` values: `pending` (not touched by anyone), `needs_review` (agent-reviewed, awaiting human confirmation), `reviewed`. Filter-only extras: `untagged` (no non-system tags), `agent_reviewed` (any agent-reviewed file), `all`.
- Creation endpoints are idempotent: `created: false` when the thing already existed (names match case-insensitively).

```bash
export MB=http://localhost:3001/api/agent/v1
export TOKEN=mb_xxxxxxxx        # from Settings > Agent API
AUTH="Authorization: Bearer $TOKEN"
```

## Endpoints

### Discovery and state

```bash
curl $MB/                      # index (public)
curl $MB/openapi.json          # OpenAPI 3.1 (public)
curl -H "$AUTH" $MB/start-here # prioritised checklist: {all_clear, steps:[{n, who: agent|human, say, tool?}]}, limited to what this token can do. Catalog-only tokens may call it
curl -H "$AUTH" $MB/status     # counts per status, leased count, requires_confirmation, ffmpeg availability
curl -H "$AUTH" $MB/taxonomy   # categories (id, description, selection single|multi, is_system, tags[]) and folders (id, path, counts)
```

Always read `/taxonomy` first: category and tag **descriptions** tell the agent how the user wants things classified, and `selection: "single"` means at most one tag per file in that category.

### Listing files

```bash
curl -H "$AUTH" "$MB/files?status=pending&limit=50"
curl -H "$AUTH" "$MB/files?folder=Brands/Acme&subfolders=1&search=logo"
curl -H "$AUTH" "$MB/files?folder=none&status=untagged"         # unfiled
curl -H "$AUTH" "$MB/files?cursor=120&limit=50"
curl -H "$AUTH" $MB/files/42
```

Query: `status`, `folder` (id, path or `none`), `subfolders` (`1` default, `0` = that folder only), `tags` (comma-separated tag ids), `search` (filename, notes, uploader, original caption, current published AI description and accepted Moment titles, descriptions and sound cues when enabled), `favorites=1`, `limit` / `page_size` (default 50, max 1000), `cursor`, and:

| Param | Meaning |
|---|---|
| `uploader` | A user id (the account that added it), `none` (nobody known: no account and no uploader name), or text matched (contains, case-insensitive) against the uploader name: the original author if one was set, else the account name. |
| `has_source` | `true`: has a `source_url` or `source_post_id`; `false`: has neither. |
| `source_post_id` | Exact match. |
| `duration_min`, `duration_max` | Seconds. |
| `fields` | Comma-separated file fields to return (`id` is always included), e.g. `fields=id,filename,duration,uploader,source_url`. Unknown names are a 400. |
| `compact=1` | One line per file instead of objects: `{"format":"compact","columns":[...],"separator":" | ","lines":["12 | clip.mp4 | 31.2 | ..."],"total":..,"next_cursor":..}`. Columns default to `id, filename, duration, file_size, uploader, source_url, source_post_id, folder_path, tags_by_category`; `fields` overrides them. |
| `export=csv` | `text/csv` for the page (default `page_size` 1000, columns from `fields` or a default set), formula-injection-safe. Headers `X-Total-Count` and `X-Next-Cursor` (empty on the last page): pass the cursor back for the next page. |

```bash
curl -H "$AUTH" "$MB/files?has_source=false&uploader=linkedin&page_size=1000&compact=1"
curl -H "$AUTH" "$MB/files?export=csv&fields=id,filename,uploader,source_url,tags_by_category" -o files.csv
```

A file contains `group_id`, `group_title`, `group_position` and `group_size` (clips that belong to one media group, e.g. the items of a multi-item post; all `null` for ungrouped clips; the list is NOT collapsed, so every clip is returned and should be tagged on its own), `uploader` (the original author when one was set, otherwise the display name of whoever added it, or `null`), `uploader_account` (the account that added it), `upload_source` (`user`, `import`, `scan` or `null`), `source_url`, `source_post_id`, `description`, `tags` (with `source`), `tags_by_category`, `folder_path`, `notes`, `review` and `urls`.

### Finding duplicates

Duplicates are found by **content**: a file's fingerprint is a perceptual hash of 5 evenly spaced frames, stored after it is first computed (needs ffmpeg). Two videos match when their durations are within 1 s or 3 % and the frames that can be compared are similar (`similarity` 0-1; 0.9 is the default threshold, 0.97 and up is the same footage re-encoded or resized). Blank frames (fades, black intros) are ignored.

```bash
curl -H "$AUTH" "$MB/duplicates?min_similarity=0.9&max_compute=50"           # groups of existing videos
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/match -d '{"url": "https://..."}'   # nearest library videos
```

- `GET /duplicates` (`folder`, `min_similarity` 0.5-1, `max_compute`): `{"groups": [{"match": "identical|same_footage|similar", "min_similarity", "suggested_keeper", "files": [...]}], "videos_scanned", "pending_fingerprints", "complete"}`. At most `max_compute` (default 50) missing fingerprints are computed per call; repeat while `complete` is `false`. Read-only. `suggested_keeper` is the most tagged copy, then the oldest.
- `POST /match` with exactly one of `url` (downloaded to scratch space and not imported), `path` (a file on the server inside `MEDIA_DIR` or the import folders) or `file_id`; optional `limit` (5), `min_similarity` (0), `duration_window` (0.25 = candidates within 25 % of the duration; widen to find trimmed cuts), `max_compute`. Returns `{"source", "matches": [{"file_id", "similarity", "duration_diff", "same_size", ...}], "likely_duplicate", "complete"}`.

### Looking at a clip

Requires `ffmpeg` on the server (the Docker image has it); responses are `503` otherwise. Frames are cached under `DATA_DIR/frames/<file id>/`.

```bash
curl -H "$AUTH" "$MB/files/42/frames?count=8&width=640"                 # timestamps + URLs (JSON)
curl -H "$AUTH" "$MB/files/42/frames/3.jpg?count=8&width=640" -o f3.jpg   # one frame
curl -H "$AUTH" "$MB/files/42/contact-sheet.jpg?count=9&cols=3" -o sheet.jpg
curl -H "$AUTH" "$MB/files/42/thumbnail.jpg" -o thumb.jpg
```

`count` is capped at 16, `width` at 1024. Frames are evenly spaced across the duration (middle of each slice). The contact sheet is a single JPEG whose longest side is at most 1568 px, tiles in reading order; the `X-Frame-Times` response header lists each tile's timestamp in seconds. Images return a single frame.

### Writing

All update objects accept any of:

| Field | Meaning |
|---|---|
| `add_tag_ids`, `remove_tag_ids`, `set_tag_ids` | By id. `set_tag_ids` replaces all non-system tags. |
| `add_tags`, `remove_tags` | `[{"category": "Brand", "name": "Acme"}]` |
| `set_category_tags` | `{"Video Type": ["Explainer"]}` replaces **only** that category (empty array clears it). |
| `notes`, `notes_mode` | `replace` (default) or `append` (adds a blank line then the text). `null` clears. |
| `folder_id` / `folder_path` | Move into a folder; `folder_id: null` unfiles. Not both. |
| `favorite` | boolean |
| `uploader`, `upload_source`, `source_url`, `description`, `source_post_id` | Source details: the original author (e.g. the LinkedIn poster), `user` / `import` / `scan`, the http(s) URL, the post's caption, the post id. `null` or `""` clears. Recorded in the file's History and restored by Undo. |
| `mark_reviewed` | See confirmation mode above; also releases the file's lease. |

Request-level flags: `create_missing` (create unknown categories, tags and folders instead of failing) and `dry_run`.

```bash
# one file
curl -H "$AUTH" -H 'Content-Type: application/json' -X PATCH $MB/files/42 -d '{
  "set_category_tags": {"Video Type": ["Explainer"], "Mood": ["Calm"]},
  "add_tags": [{"category": "Brand", "name": "Acme"}],
  "notes": "Clean isometric explainer; good easing on the title card.",
  "folder_path": "Brands/Acme", "mark_reviewed": true, "create_missing": true }'

# many files, different changes (validate all, then apply)
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/files/bulk -d '{
  "dry_run": true, "create_missing": true,
  "updates": [
    {"file_id": 42, "set_category_tags": {"Video Type": ["Explainer"]}, "mark_reviewed": true},
    {"file_id": 43, "add_tags": [{"category": "Brand", "name": "Globex"}], "notes": "logo sting"}
  ] }'

# the same change to many files
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/files/apply -d '{
  "file_ids": [42, 43, 44], "folder_path": "Inbox review", "mark_reviewed": true }'

# just mark reviewed
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/files/review -d '{"file_ids": [42, 43]}'
```

A successful write returns `{dry_run, applied, unchanged, activity_id, created: {categories, tags, folders}, results: [{file_id, changed, tags_added, tags_removed, folder?, notes_changed?, ...}]}`. `activity_id` is what you undo with.

Create taxonomy explicitly (idempotent; `201` when created, `200` with `created: false` otherwise):

```bash
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/categories -d '{"name":"Mood","description":"Overall emotional feel","selection":"single"}'
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/tags -d '{"category":"Mood","name":"Calm","description":"Slow, soft motion"}'
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/folders -d '{"path":"Brands/Acme"}'
```

### Work queue (parallel agents)

`POST /queue/claim` leases up to `limit` (default 10, max 100) files of the given `status` (default `pending`) for `lease_seconds` (default 900, 30-3600). Leased files are skipped by other claims until the lease expires, they are released, or the file is marked reviewed. Leases are advisory: they do not block writes. `owner` defaults to the token name; pass distinct owners for several workers sharing a token.

```bash
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/queue/claim -d '{"limit": 10, "lease_seconds": 900}'
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/queue/release -d '{"file_ids": [42]}'   # omit file_ids to release everything you hold
```

### Importing

```bash
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/import/urls -d '{"urls": ["https://..."]}'   # 202 + job
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/import/urls -d '{
  "items": [{"url": "https://...", "uploader": "Ada Lovelace", "description": "caption", "source_post_id": "7012345"}],
  "dry_run": true, "on_duplicate": "skip"}'
curl -H "$AUTH" -H 'Content-Type: application/json' -X POST $MB/import/folder -d '{"path": "/import/clips", "mode": "copy"}'
curl -H "$AUTH" $MB/import/jobs/JOB_ID          # per-item status; poll until "done": true (?only_problems=1)
curl -H "$AUTH" $MB/import/jobs
```

Jobs run in the background one at a time. Folder preparation, queued jobs, active jobs and retries share a limit of 10. Additional requests get `429`. Live streams and playlists are unsupported. URL imports refuse private, loopback, link-local and cloud-metadata addresses (also after redirects and DNS lookups) unless the server sets `ALLOW_PRIVATE_IMPORTS=1`; yt-dlp runs with a 30 s socket timeout and is killed after 30 minutes. Folder imports never overwrite: an identical file already at the destination is a `duplicate`, a different one gets a ` (2)` suffix. Item statuses: `imported`, `duplicate` (URL or file already in the library), `would_import` (dry runs only), `in_place` (folder already inside `MEDIA_DIR`), `failed` (with `error`). Folders must be visible under `MEDIA_DIR` or `IMPORT_DIR` / `IMPORT_ALLOWED_DIRS`. Jobs and per-item status are stored in the database (newest 200 kept) and survive restarts. A job that was queued or running when the server stopped becomes `interrupted` with its unfinished items marked `interrupted`; it is not restarted on its own. `POST /import/jobs/{id}/retry` (optional `{"include_failed": true}`) re-runs just those items with the job's original options and attribution, after checking the library for items that already finished (matched by source URL), so clips are not duplicated.

URL imports take `urls` (strings) and/or `items` (objects with `url` and optional `uploader`, `description`, `source_post_id`, saved on the new file), 500 in total, plus:

- `dry_run: true` downloads each video to scratch space (`MEDIA_DIR/.import-tmp`, removed afterwards) and reports what would happen without importing anything or changing any file.
- A **duplicate** is an existing file with the same `source_url` or `source_post_id` (no download needed) or, after downloading, the same content (close duration plus a similar perceptual fingerprint, threshold `min_similarity`, default 0.9). Such items get `status: "duplicate"`, `duplicate_of` (file id), `duplicate_basis` (`source_url`, `source_post_id`, `content` or `path`), `similarity` and `would` (`skip` or `enrich`).
- `on_duplicate`: `skip` (default), `enrich` (fill the existing file's **empty** `uploader`, `description`, `source_post_id`, `source_url` from the item; never overwrites; logged in the activity log, see `activity_id` and `enrich_fields`) or `import_anyway` (no duplicate checks; imports a second copy).
- Posts with several videos (LinkedIn) are not downloaded: that item fails with `error_code: "multi_video_post"` `media_count` and a `media` list (number, kind, duration), while the other items continue. Only the post's own media counts. Import those from the web UI, which downloads every clip and groups them.

### Control: delete, rename, merge, taxonomy, folders, bulk, flag

All of these take `dry_run` and return `{action, applied, dry_run, needs_confirm, activity_id, ...}`. **Destructive** ones apply only with `"confirm": true`; without it they return the preview with `needs_confirm: true` and change nothing. Applied changes are logged in `/activity` with a journal of inverse steps; `POST /activity/{id}/undo` reverses a change made with your own token.

| Endpoint | Body | Notes |
|---|---|---|
| `POST /files/delete` | `{file_ids, expand_groups?, confirm}` | Soft delete to the Trash; nothing leaves the disk; no purge for agents. |
| `POST /files/{id}/rename` | `{filename}` | Use a basename up to 200 characters including the extension. No leading dot, `..`, slash, backslash or NUL. An omitted extension is preserved. Returns 409 for a collision on disk or in the library. |
| `POST /files/merge` | `{keep_id, merge_ids, confirm}` | Tags added to the keeper (its single-select choices win), notes appended under "Merged from", empty source fields and favorite carried over; merged files go to the Trash. |
| `POST /files/bulk-update` | `{filter, changes, create_missing?, dry_run?, confirm?}` | `filter` takes the list filters (status, folder, subfolders, tags, search, favorites, uploader, has_source, source_post_id, duration_min, duration_max); at least one. `changes` are the update fields. Max 2000 matches; more than 25 need `confirm`. The preview returns `matched`, `sample_file_ids`, `preview`. |
| `POST /taxonomy/edit` | `{action, ...}` | Actions `rename_category`, `update_category` (description, selection), `rename_tag`, `update_tag`, `move_tag` (`to_category`), `merge_tags` (`into_tag`, `into_category?`), `merge_categories` (`into_category`), `delete_tag`, `delete_category`, `reorder_categories`, `reorder_tags` (`order`). merge_* and delete_* need `confirm`. Single-select categories are protected: a move or merge that would leave a file with two tags is refused (422). |
| `POST /folders/edit` | `{action: rename\|move\|delete, folder, new_name?, to?, position?}` | `folder`/`to` are a path or an id (`to` null = top level). Delete moves contents up one level and needs `confirm`. |
| `GET` / `PUT /style-guide` | `{text, mode?: replace\|append}` | Conventions the agent reads; also in `GET /taxonomy` and `/queue/next-batch`. |

**Flag for human review**: any update takes `"flag": {"reason": "...", "confidence": 0.4}` (not together with `mark_reviewed`); `"flag": null` clears it. A flagged file leaves the pending queue, shows as waiting for a human (Inbox, `status=flagged`, `flag` on the file object, `/health`), and a person marking it reviewed clears the flag.

**Next batch**: `POST /queue/next-batch` (`limit` 8, `status`, `lease_seconds`, `owner`, `examples` 3) claims files like `/queue/claim` and also returns `taxonomy`, `style_guide`, `examples` (recently reviewed files), `remaining` and `workflow`.

**Hearing and seeing**: `GET /files/{id}/contact-sheet.jpg` takes `start` and `end` (seconds) to tile frames of just that range. `GET /files/{id}/transcript` (`start`, `end`, `refresh`) returns `{available, status, text, segments, language}` from a local whisper (optional, cached; see MCP.md); `status` is `ok`, `no_speech_detected` or `no_audio`, and `available: false` with a `reason` when no backend is installed.

**Intake**: `POST /import/list` `{text, format?: auto|lines|csv, ...import options}` parses pasted URLs or a CSV (`url`/`link`, `uploader`/`author`, `description`/`caption`, `post_id`) and starts a URL import (`parsed`, `warnings` in the response). `/import/urls` also takes `multi_video: "import_all"` (default `"error"`) for posts with several videos.

**Housekeeping**: `GET /health` (issues with severity, count and sample; tool availability; disk space), `POST /export` `{format: json|csv, include_trash?, save?}` (metadata only, inline up to 4 MB or saved to the server's export folder).

### Activity and undo

```bash
curl -H "$AUTH" "$MB/activity?limit=20"        # newest first; ?id=N returns before/after snapshots
curl -X POST http://localhost:3001/api/activity/17/revert    # UI endpoint, no token (admin session when login is on)
```

Taxonomy creations appear in the log but cannot be reverted (delete the tag/category/folder in Settings instead).

## Legacy triage prompt

For cataloging with original video review, use the [catalog workflow](MCP.md#full-video-cataloging). The following example is for thumbnail triage only.

Copy this into an agent's instructions (replace the base URL, keep the token in an environment variable or secret store, never in the prompt):

```
You triage a MotionBase media library through its Agent API.
Base URL: http://HOST:3001/api/agent/v1   Auth: Authorization: Bearer $MOTIONBASE_TOKEN
Full reference: GET /openapi.json.

Setup (once per run):
1. GET /status to see how many files are pending and whether ffmpeg is available.
2. GET /taxonomy. Read every category and tag description: they are the user's rules.
   Prefer existing tags. Only create a new tag when nothing fits, using POST /tags or
   create_missing, and give it a short description. Never invent near-duplicates.
   Categories with selection "single" take at most one tag per file.
   Categories with is_system true are read-only.

Loop until /queue/claim returns no files:
3. POST /queue/claim {"limit": 8, "lease_seconds": 900}.
4. For each file, GET /files/{id}/contact-sheet.jpg?count=9&cols=3 and look at it
   (use /frames/{i}.jpg?count=8 for detail on a specific moment). Use filename, duration,
   and existing tags/notes as extra context. Stills: the single frame is the contact sheet.
5. Decide, per file: category tags via set_category_tags, a one-to-two sentence factual note
   (what it shows, notable motion technique; no speculation), and a folder_path only if
   an existing folder clearly fits. If you are unsure about a file, do NOT mark it
   reviewed; add a short note explaining the doubt and leave it pending.
6. POST /files/bulk with all decisions for the batch, first with "dry_run": true,
   check the results, then repeat without dry_run. Include "mark_reviewed": true only for
   files you are confident about. If you get a 422, fix every listed error and resend.
7. POST /queue/release {} for anything you claimed but skipped.

Rules: never delete or rename anything (the API cannot). Be consistent across files.
If anything looks wrong afterwards, tell the user the activity_id so they can revert it.
When finished, report counts: reviewed, left pending (with reasons), tags created.
```

## Download link for the original file

`POST /files/{id}/download-url` with optional `{ttl_seconds}` (60 to 604800, default 3600) returns `{url, expires_at, size_bytes, mime_type, ...}`. `GET` the URL (no auth header, `Range` supported) to download the whole file. Expired links answer `410`. Links stop working once the media is replaced, and a request for a link answers `409` if the file changed on disk since the last scan. Set `PUBLIC_URL` so the URL is reachable from the caller.

## Moments (preview)

Named time ranges inside a clip. Off by default: while an admin has not turned on Settings, General, "Moments", both endpoints answer `404 {"code": "moments_disabled"}`. Agents read moments and may propose new ones for review.

- `GET /files/{id}/moments` returns the file's accepted moments (`start_ms`, `end_ms`, `title`, `description`, `sound_cue`, `tags`, `revision`) and the file's `media_rev`. `stale: true` means the file changed after the moment was marked.
- `GET /moments/search?q=pill typography&moment_tags=3,9` returns files with their matching moments. Every word and tag condition must match the **same** moment. Other filters are the usual file filters and only narrow the files; `tags` there means whole-clip tags. Page with `next_cursor`.

- `POST /files/{id}/analysis-proposals` proposes moments, tags, a description and measurements as drafts for a person to review in the Inbox (see `docs/MOMENTS.md`). Body: `idempotency_key` (required), `dry_run`, `media_rev`, `moments[]`, `fields[]`, `measurements[]`, `model`, `provider`, `prompt_version`, `input_modes`. Never marks the file reviewed. Identical proposals a person rejected come back as `skipped: previously_rejected`. `GET` on the same path lists proposals and decisions.

MCP: `motionbase_get_moments`, `motionbase_search_moments`, `motionbase_propose_moments`, `motionbase_get_proposals`. To look at a moment use `motionbase_view_contact_sheet` with `start` / `end` in seconds.

## Catalog API

Use the [full-video workflow](MCP.md#full-video-cataloging) for library sweeps. Catalog-only tokens can read status, taxonomy and the style guide and call the following routes under `/api/agent/v1`. Admins manage runs in the dashboard.

| Method and path | Request |
|---|---|
| GET /catalog | List run IDs and progress |
| GET /catalog/backlog | Read-only. Videos with no done or review item at their current media revision: `videos`, `total_duration` (seconds), `unknown_duration`, `queued` (already in an open run), `unqueued` and a `sample` of up to five `{file_id, filename}` |
| POST /catalog/draft | Create a **draft** run for administrator approval. Body is optional: `name`, `scope` (`all`, `untagged`, `folder`, `ids`), `folder`, `file_ids`, `limit`, `exclude_completed` (default true), `min_duration`, `max_duration`, `max_bytes`, `generate_moments`, `require_coverage`, `token_budget`. Other keys get 400. A draft is a paused run whose `pause_reason` starts with `Draft: `. `POST /catalog/next` answers 409 until an administrator presses Resume in AI Catalog, so no inference or spend starts. One open draft at a time (409), and 400 when nothing is left to catalog |
| POST /catalog/start | Only when the user asks. `run_id` approves that draft (an active run is returned unchanged; a paused one is refused), or send the draft options to create an active run. `exclude_completed` defaults to true and `generate_moments` to the Moments setting |
| POST /catalog/next | `run_id`, optional `owner` and `recover` (reclaim that stopped worker’s open lease with the same token). With `recover: true`, set `recover_file_id` to restrict recovery to one assignment for that owner and token. A waiting response indicates open leases |
| POST /catalog/renew | `lease` |
| POST /catalog/sequence | `lease`, `start` and `end` in seconds, optional `count` |
| POST /catalog/submit | `lease`, `model`, `evidence`, `outcome` (done, review, failed), `watched_full_video`, `dry_run`, optional `ai_description`, `tokens`, `cost_usd`, and `tags` array of {category_id, name, confidence} with scores from 0 to 1 |
| GET /catalog/{id}/report | Read a run without acquiring a lease. Optional `after` file ID, `limit` (1–100) and `state` (pending, watching, done, review, failed or moments for pending Moment decisions). MCP defaults to 10 and accepts up to 50 |

### Decision contract

A watch response adds `revision`, `previous_failures`, `generate_moments`, `existing_moments` when enabled, `require_coverage` and decoded `quality` options. Use the permanent guide and current aliases from taxonomy. Each file is leased independently of its group. Download the original with one full GET. Check bytes and renew before expiry. Follow the [worker guide](CATALOG_WORKER.md) for bounded retries and recovery.

Submit a preview with `dry_run: true`. Inspect the returned file, state, additions, vocabulary, conflicts, warnings, suggestions, coverage status and Moment counts. Skipped entries distinguish duplicate ranges from unresolved tag labels. Repeat the same decision with `dry_run: false` and the resulting `preview_hash`. A mismatch returns 409 and rolls back the entire submission. Older clients can omit the hash. An accepted submission consumes the lease. Read the report after a lost response. Never reuse an expired or consumed lease.

- A successful review requires `watched_full_video: true` and completed original delivery. Use `done` with tags or `review` for uncertainty. Supply concise time-specific evidence and a separate searchable AI description, each up to 2000 characters. Blank `ai_description` is treated as omitted. Write plain English for search, separate from the source caption. Send at most 60 tags with names of 1–100 characters. Give each tag its own `confidence` and optional timed `evidence` up to 1000 characters. Review rules can send a decision to review even when the model proposes done.
- If Moment generation is requested, send `moments` from the same review. Use an empty array when appropriate. Each of up to 50 entries has integer `start_ms`, exclusive `end_ms`, a title (200 characters), description, confidence, evidence, optional sound_cue and up to 30 tags as Category/name strings. Drafts and the file decision share one transaction. Use the existing human [review workflow](MOMENTS.md). Catalog-only tokens cannot use the standalone proposal endpoint.
- On Codex usage limits renew the lease and wait for reset. Use `failed` for incomplete work, with false viewing declaration, no tags or Moments, evidence and optional `failure_code`. Include partial coverage and usage when available. Provide `model`, `reasoning_effort`, `prompt_version` and `methodology` for attribution.
- `coverage` contains `duration_ms`, `has_audio` (boolean or null), `audio_status` (absent, reviewed, silent, unsupported, unknown or incomplete), `source` (cli or model), `status` (complete, incomplete or unverifiable), `windows` and optional `failures`, `uncovered` and `audio_uncovered`. Failures are short strings. Gaps are start_ms/end_ms pairs. Each window has start_ms, end_ms, booleans frames and audio for returned modalities, requested fps, positive pages, pagination_complete, optional detail and returned frame_count. Consolidate pages of one range. The server recomputes gaps, checks media duration, and rejects known incomplete work. Only CLI-observed delivery with complete telemetry qualifies for complete status. Self-reports and unsupported audio remain unverifiable. Keep raw media, private references and cursors out of reports.
- `usage` can contain input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens, retry_tokens, retries, elapsed_ms, unknown_attempts, estimated_cost_usd and retry_cost_usd. Top-level tokens is the same total. Top-level cost_usd is reported cost only. Include retries in totals, count cached and reasoning tokens only once, and omit unavailable values. The duration-weighted forecast assumes one worker and falls back to per-video means for unknown durations. The manual unit cost never counts as measured spend. For Codex subscriptions use a token budget because USD usage can be unavailable.

### Reports and administration

The agent report returns `run`, `audit`, `items`, `more` and `next_after`. The audit covers the entire run regardless of page or filter. File results include the original media revision, status, current revision, Moment decisions, coverage, usage and previous failures. Legacy `result` and `proposals` remain JSON strings. Expired leases count as pending. Run-level applied and created counts reflect current ownership. Audit counts include historical decisions. `audit.library` counts each currently available revision once across non-undone runs. Check `audit.reconciled` separately from `audit.queue_drained`.

Session administrators use `POST /api/catalog/preview` and `POST /api/catalog` with the same options plus the returned `selection_hash` on creation. Scope can be all, untagged, folder, ids (file_ids) or filtered (Library filters). Options include limit, seed, stratify, exclude_ids, min_duration/max_duration in seconds, max_bytes, since_run, exclude_completed, missing_description, missing_moments, generate_moments, require_coverage, quality, token_budget and cost_budget. Quality accepts thresholds by category ID, approve_new (require human approval), require_attribution, min_tags, max_tags, min_description, min_evidence and checkpoint_interval.

Preview returns `warnings` for setup and missing durations and `overlaps` with file and run IDs. Outstanding revisions in active or paused queues, including retryable failures, are excluded and rechecked at claim. `exclude_completed` now defaults to true for done and review items, so clients that relied on the old default must send `exclude_completed: false` to repeat completed work. Set it to false to intentionally repeat completed work. `since_run` compares the entire library at run creation. Claim failures `media_changed` and `overlap` cost zero and are excluded from retry. See `retryable_failures` in the run summary.

Under `/api/catalog/{id}`, GET report includes the original selection and rule snapshot. GET export downloads the complete JSON. POST review/{file} accepts tag choices and an optional edited ai_description. POST description/{file} requires the previous value and ai_description or null. GET undo-preview returns a plan and undo_hash for POST undo with confirm set to true. POST resume accepts revised cumulative budgets. Only explicit human action should resume a checkpoint.

- Admin `POST /api/catalog/{id}/approve-reviews` takes `min_confidence` from 0 to 1 and `dry_run: true`. Inspect `clips`, `skipped`, `assignments`, `descriptions` and grouped `new_names`. Repeat with `dry_run: false` and the returned `preview_hash`. A changed plan returns 409. Only current reviews with at least one scored tag, all scores meeting the threshold and no conflicts qualify. Check warnings before approving. Moment decisions remain separate.
- Admin `POST /api/catalog/{id}/resume` accepts `reconcile` for verified missing spend. For example, send `{"reconcile":{"tokens":{"count":2,"amount":150}}}` when `usage.unreconciled_tokens` is 2 and provider records show 150 additional tokens beyond recorded totals. Use `usd` with `usage.unreconciled_usd` for missing cost. Counts include archived attempts. Corrections are audited and appear separately in `run.reconciliation`. Only remaining budgets include those adjustments. A new gap requires another reconciliation.
