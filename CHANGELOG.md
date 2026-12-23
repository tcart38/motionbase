# Changelog

All notable changes to MotionBase are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/). MotionBase is pre-1.0 (0.x): the API, database and settings may still change between minor versions. The first stable release will be 1.0.0.

## [Unreleased]

### Added
- **MotionBase can tag videos by itself.** Under **Settings → AI**, use a Gemini, OpenAI or Claude API key, your own AI server (Ollama, LM Studio and others), or the new worker container with your Codex, Claude or Gemini subscription. It adds tags, a description and Moments. It is off until you set it up.
- **Sign the worker in from Settings → AI.** Pick Codex or Claude, follow the link and code on the page, and switch between them without restarting anything.
- Choose the model and effort the worker uses under **Settings → AI**, separately for Codex, Claude and Gemini (model only).
- Turn on **Tag new videos automatically**, or choose **Tag with AI** on a video, a selection or a filtered view.
- **Clear file names while tagging.** The file on disk is renamed by your naming rule. Names you typed stay, and undo brings the old name back. Turn it off under **Settings → AI**.
- **Never tag with AI** keeps AI away from a video.
- **Transcripts.** The player has a Transcript tab: click a line to jump there, copy it, or save it as a Moment. Library search finds what is said. Transcripts are made on your own server in the background.
- **See one person's videos.** With accounts on, **Uploaded by** is in the Library filter bar from the start, and the uploader is listed with a video's tags. Click the name to see everything they added.
- Rows under the seek bar show scenes, speech and Moments. Turn each on or off with the player's **Layers** button. The AI description is above the player's tabs.

### Changed
- **Inbox and AI Catalog are now one page, Review**, which also shows what is being tagged, what could not be tagged and why, and what was tagged, with undo. Old links still work. The form for creating a run and editing a published description are gone; the API still has both.
- All AI settings are on one page. The API instructions moved from Settings to the docs.
- The player's History is now at the bottom of Info, says what AI did in plain words, and shows "You" when accounts are off.
- **The MCP server has 18 tools instead of 44.** Agents see the new list when they reconnect. If you saved prompts that name tools, compare them with the [tool list](docs/MCP.md#tools).

### Fixed
- The sign-in page shows the MotionBase icon.
- The player's fullscreen button no longer drops to a second line in narrow players.
- Times such as "0 minutes ago" now read "1 minute ago".

- The Library filter bar shows only the filters you choose; every other filter is under **More filters**, where **Always show** pins or unpins it. A filter in use stays in the bar.
- The catalog worker no longer fails a video's coverage check when Video Understanding pages are continued with equivalent arguments (such as `0` vs `0.0`) or a page is retried.
- You can play videos in the Trash without restoring them.

### Added
- MotionBase has an app icon, shown in the browser tab and in Unraid's Docker tab.

### Fixed
- Going back from a video returns the Library to the same spot, including several pages deep, after a long watch and in the Moments view. A position from one folder or filter is no longer applied to another.
- Library cards are all the same height: tags stay on one line, with the rest counted in "+N".
- Videos that AI Catalog finishes are now marked reviewed and leave the Inbox, including ones cataloged earlier; undoing a run restores this.
- An agent asked to run cataloging starts a waiting draft instead of telling you to approve it first.
- A LinkedIn link imports only that post's own media. Videos from other posts listed on the page, and anything in comments, are no longer saved under your link, and the same video is not imported twice.

### Changed
- When a LinkedIn post has several videos, **Add Media** shows each with a thumbnail and duration so you can choose. Tick **Import all videos from this post** to skip that step.

### Changed
- Importing from a URL no longer writes the author, link and caption into a video's notes. They appear in the player's **Info** tab as **Source URL**, **Author**, **Posted** and an expandable **Post description**. Notes already on existing videos are left as they are.
- **Moments from agents are now accepted automatically** and searchable at once, instead of waiting for approval. Turn off **Settings → General → Add agent moments without asking me to approve them** to review them as before. Drafts already waiting stay in the Inbox. Undoing a catalog run still removes its untouched moments.

### Added
- You can run cataloging entirely from your agent's chat: `motionbase_catalog_start` (`POST /api/agent/v1/catalog/start`) analyzes new videos, re-analyzes the whole library, or starts a draft when you ask. **This means an agent token can now start a run without an administrator pressing anything.** Runs paused by a checkpoint or an administrator still need an administrator.
- Runs and each committed submission report a text `progress_bar` that agents show in chat.
- Agents can start from `motionbase_start_here` (also `GET /api/agent/v1/start-here`): the MCP server now tells every client to call it first, and it returns a short prioritised checklist (setup gaps, uncataloged backlog, drafts awaiting approval, active runs, reviews, failed videos, failed imports) with the exact next tool and which steps need a human. New `motionbase_catalog_backlog` (`GET /catalog/backlog`) counts uncataloged videos, and `motionbase_catalog_draft_run` (`POST /catalog/draft`) queues them as a paused draft run that only an administrator can approve, so an agent cannot spend model budget on its own.
- `CATALOG_AUTO_DRAFT_MIN=N` (off by default) drafts a catalog run after a scan once N videos are uncataloged and no run is open. It never starts the run.
- `catalog_worker.py --follow` keeps serving approved runs and polls for the next one instead of exiting when a queue drains.
- AI Catalog shows a notice with how many videos are not yet cataloged (about how many hours) and a button to start a run (`GET /api/catalog/backlog`, administrators). Agent drafts appear with a Draft badge, who drafted them and an "Approve and start" button, and the AI Catalog sidebar item shows how many drafts await approval.
- `g c` opens the AI Catalog (administrators), alongside the other `g` shortcuts. The Inbox keys now share the app's keyboard handling and the "?" cheat sheet is the only shortcut list.

### Changed
- AI Catalog is rebuilt around one screen: what to tell your agent, the current run with a single progress bar, its videos (collapsed unless they need you) and a list of all runs. Category rules moved to **Tag rules**, technical reports to **Run details**.
- **New run** is a short form with a live count. Sampling, seeds, extra filters, confidence thresholds and budget fields are gone from the form (the API still accepts them, and budgets can be set when resuming).
- Agent drafts now use the same review rules as runs made in the UI (approval for new tag names, attribution evidence, coverage records).
- Large libraries scroll more smoothly: Library cards that are off screen skip layout and paint (`content-visibility`).
- **MCP client config:** the stdio server files were renamed, `mcp/index.js` is now `mcp/stdio.js` (in Docker: `docker exec -i motionbase node /app/mcp/stdio.js`) and `mcp/src.js` is now `mcp/server.js`. Update the command in any MCP client config that runs the stdio server. The `/mcp` HTTP endpoint is unchanged.
- The Python catalog worker moved from `scripts/` to `worker/`: run `python3 worker/catalog_worker.py`.
- yt-dlp is no longer upgraded (with errors hidden) on every container start. The app upgrades it in the background at most once a day, logs the result and never delays startup. Running the backend without npm (`node src/index.js`) no longer reads `backend/.env`; `npm run dev` and `npm start` still do, through Node's `--env-file-if-exists`, and the `dotenv` dependency is gone.

### Security
- Protected routes require login regardless of path casing. Web writes check origins even with login off, and the server no longer grants open CORS access. First setup creates only one admin. `TRUST_PROXY` now counts hops, with `true` meaning one.
- File renames reject unsafe or occupied names and web edits roll back on failure. Only admins can remove missing records, and the file must still be absent.

### Fixed
- The catalog worker recognises Codex's dotted video tool names (`video_understanding.video_view`), so viewed clips no longer fail with "No confirmed video_view". A coverage window the model declares with no pages now fails the clip as incomplete coverage instead of being rejected by the server's schema.
- `POST /match` with a `url` now counts against the same limit of 10 active imports as other imports, and a client that disconnects cancels the download instead of leaving yt-dlp running.
- AI Catalog waits through Codex limits, prevents overlapping reviews, tracks tags by media revision and supports budget recovery. Run previews flag missing setup, progress shows hours left and reviewers can preview bulk approvals with grouped new names. The worker defaults to `gpt-6.3-astra` and writes plain-English descriptions for search. New runs skip clips already analysed at their current revision (`exclude_completed` now defaults to true; send `false` to repeat them).
- URL imports refuse private, loopback, link-local and cloud-metadata addresses (IPv4 and IPv6, after redirects and DNS lookups) and LinkedIn fetches follow the same rule; set `ALLOW_PRIVATE_IMPORTS=1` to import from your own LAN. yt-dlp now has socket and total timeouts and is killed when it hangs, so one stuck download no longer blocks later imports. Folder preparation and retries count toward the 10-job limit. Live streams and playlists return clear errors, and Docker supports AES-128 HLS recordings.
- Uploads are limited by `MAX_UPLOAD_BYTES` (default 2 GiB) and only accept file types the scanner indexes. Uploads and imports are indexed even while a scan runs, by exact path instead of rescanning the whole library.
- Uploads and imports reserve paths belonging to missing and trashed files. In-place imports skip hidden folders. Numbered filenames fit the 255-byte limit even when the original name contains multibyte characters.
- The browser's Import from URL now runs as a job (`POST /api/import` + `GET /api/import/jobs/{id}`). Only the browser user who started it can poll it through the web UI, and file history credits that user. LinkedIn page reads stop at 5 MiB. LinkedIn imports handle single images and GIFs and fall back to direct video downloads when extraction fails.
- Bulk updates reject deleted or malformed tag filters instead of editing the whole library. Search treats `%`, `_` and `!` literally.
- Undo refuses when later edits touched the same records (merges, renames, notes) and keeps tag confidence and catalog runs. Undoing bulk "mark reviewed" restores prior review and flag state and leaves completed clips alone.
- Signed download links stop working when media is replaced, and sending checks the file's size and modification time.
- Replacing media clears its duplicate fingerprint and old aspect-ratio tag. Duplicate detection no longer blocks the server or overflows with large identical groups.
- MCP links use the same trusted public address as the Agent API. The library skips group ranking when no groups exist.
- The startup scan runs, `SCAN_INTERVAL` seeds the setting on a fresh database, and scans probe three files at a time, batch their updates and finish rows left half-probed by a crash.

### Changed
- The dark theme's primary and destructive colours are lighter for better contrast, so dark-mode buttons, chips and sliders look paler.
- Improved phone navigation, filtering, playback and review, made load failures retryable, and made every file in Trash accessible to restore or permanently delete.
- MotionBase now requires Node.js 22 or later. CI and the Docker image use Node.js 22 LTS.

## [0.12.0]

### Added
- AI Catalog tracks full-video review across resumable MCP runs. It supports catalog-only tokens, per-tag confidence, category rules, human review, automatic checkpoints, usage estimates and selective undo. Database migrations 16 and 17 run on startup.
- Searchable AI descriptions stay separate from source captions. The player's Info tab compares videos by color, composition and motion.
- An optional Codex supervisor retries interrupted sessions. See [the catalog workflow](docs/MCP.md#full-video-cataloging) before starting a pilot.
- **Moments: AI proposals and Inbox review.** `POST /api/agent/v1/files/{id}/analysis-proposals` (MCP `motionbase_propose_moments`, `motionbase_get_proposals`): agents propose moments, tags, a description and measurements as drafts (idempotent, `dry_run`, bounded batches). Drafts are invisible until a person accepts them in the Inbox or player (audition, edit bounds, pick tags, accept, reject, reopen), accepting never marks a clip reviewed, and rejected suggestions are not re-proposed. No migration.
- **Moments in the Library, frames and export.** Files / Moments switch in the Library (words and tags on the same moment, why it matched, opens the player at the range), a representative frame per moment, and moments in `metadata.json` (`format_version` 3) with restore that adds what fits and reports the rest.
- **Moments search and agent tools.** `GET /api/moments/search` (and the agent API `GET /moments/search`, `GET /files/{id}/moments`, MCP `motionbase_search_moments` / `motionbase_get_moments`): words and tags must all match the same moment; file filters only narrow which files are searched. File search now also matches description and original uploader, and (Moments on) accepted moment titles.
- **Moments (preview, off by default): data model and API.** Named, taggable time ranges inside a clip, with revision-checked edits, soft delete and restore, file history, undo, and tag merges/deletions that carry moment tags along. Enable under Settings, General (`moments_enabled`); see `docs/MOMENTS.md`. Migration 15 (additive) adds `moments`, `moment_tags`, `media_analysis_runs` and `analysis_proposals`. Player controls (I / O / P, Save moment), a Moments tab and deep links (`?start_ms=&end_ms=`) are in; search and agent tools are not yet.
- Browser tests (Playwright; `cd frontend && npm run build && npx playwright install chromium && npm run test:e2e`) covering the System theme default, the filter dropdown layout, notes drafts and code splitting. They start the API on :3001 with a throwaway data dir and need `ffmpeg`.

### Fixed
- Frame stepping works after scrubbing and avoids rounding drift. Left and right arrows step while paused, and the controls show the current frame.
- Agent batch undo preserves later edits. Thumbnail batches cover every claimed clip, and transcription checks for the local model file.
- Filter dropdowns: long tag and uploader names now truncate with an ellipsis. The list's grid track was sizing to the longest name, so the label ran under the scrollbar and hid the file count (the earlier overflow fix did not cover this).

### Changed
- The player shows applied tags by category. Search for other tags or create and apply one from the picker.
- **Video length is a duration range, not a tag.** The Library filter bar has a Duration slider (min/max) over the stored duration; `GET /api/files` and `/api/files/:id/next` accept `duration_min` / `duration_max` (seconds), and `GET /api/files/duration-range` gives the slider bounds. The agent API and MCP search already took the same two parameters. Migration 14 removes a user-made "Length" (or "Video Length" / "Duration") tag category when all its tags are duration buckets like "1-2 min"; one holding anything else is kept.
- **Library and Inbox page with a cursor instead of offsets.** `GET /api/files?keyset=1` returns `next_cursor` (and `total` on the first page); pass it back as `cursor`. Files that arrive, change or leave between requests can no longer cause skips or repeats. `page`/offset still works.
- **Every list order now ends in the file id**, so equal dates, names and durations (and the file list without `collapse`) have one fixed order.
- **"Next file" uses an indexed neighbour lookup** instead of loading every matching id. From a file that no longer matches the filter (just reviewed, say) it lands on that file's neighbour rather than the first file. Migration 13 adds sort indexes (additive).
- Frontend pages are loaded on demand (route-level code splitting plus stable react and react-query vendor chunks); the entry bundle drops from about 1.03 MB to 0.64 MB.
- Inbox/Player notes keep a draft per file: switching files saves the pending edit to the file it was typed on and restores unsaved text if you come back.

## [0.11.2]

### Security
- **Download-link signing key was readable by anyone who could open the app.** The key behind `motionbase_get_file_url` links lived in the `settings` table and `GET /api/settings` returned every row without an admin check, so the key could be read and used to sign links for any file. `GET` and `PUT /api/settings` now use an explicit allowlist (`scan_interval`, `agent_requires_confirmation`, `signups_enabled`, `signups_require_approval`, plus `version` on GET), `PUT` validates every value before writing anything, and the key moved to a separate `secrets` table (migration 10) that no API returns.
- **Upgrade note:** the old key is deleted and a new one is created on first use, so every download link issued before 0.11.2 stops working (`403`). Ask for a new link. If you ran 0.11.1 with an exposed instance, treat links already issued as compromised; this rotation covers that.

### Added
- MCP tool `motionbase_get_file_url` (and Agent API `POST /files/{id}/download-url`): a short-lived HMAC-signed link (`/dl/<id>/<name>?exp&sig`, Range supported, `410` once expired) to the original file, returned as a `resource_link` with size and MIME type, so agents and downstream services can fetch the whole video. New `PUBLIC_URL` setting for the address used in links.

### Fixed
- Metadata export/restore round trip: `source_url`, author (stored uploader name), `description` and `source_post_id` are exported from their columns instead of being parsed from notes (files with blank notes lost them), `metadata.json` carries `format_version: 2`, and restore fills those fields when empty. Old exports still restore.

### Changed
- Range requests share one streaming helper (`/dl/...` and `/api/files/:id/stream`): suffix ranges (`bytes=-500`) work, an end past the file size is clamped, unsatisfiable ranges answer `416` with `Content-Range: bytes */size`, and unsupported syntax (several ranges, other units) is ignored. `/stream` used to return `NaN` ranges or invalid responses for these.
- Download links take their host from `PUBLIC_URL`, else the `Host` header; `X-Forwarded-Host`/`-Proto` are honoured only with `TRUST_PROXY=1` (they were trusted unconditionally). The MCP endpoint now passes its own computed base instead of relying on a client-supplied header.
- `POST /files/{id}/download-url` (and `motionbase_get_file_url`) refuse files flagged as missing (`404`).
- Library scans are safe against unreachable storage: if the media folder can't be read the scan aborts without changing anything, and files under an unreadable subfolder are no longer flagged missing.
- A file replaced at the same path is detected by size/mtime (migration 11, `files.media_rev`): the scan re-probes it, rebuilds the thumbnail, and drops its cached transcript and extracted frames.
- Theme defaults to System (follows the OS light/dark setting, live) when no choice is stored; the command palette offers Light, Dark and System; toasts follow the resolved theme; the pre-paint script sets `color-scheme` to avoid a flash.

## [0.11.1]

### Fixed
- URL imports (`import_urls`, `import_list`) failed on long posts with "Filename too long": the post text was used as the file name. Downloads now use `<id>.<ext>` in the scratch folder, and the library file name is built from the title afterwards, cut to about 120 bytes at a character boundary (no half characters), with `/`, `\` and control characters removed; a name that already exists gets a ` (2)` suffix.
- URL imports without an explicit uploader, description or post id now fill them from the yt-dlp metadata (explicit values from the call or CSV row still win). `on_duplicate: "enrich"` on an already imported URL reads the post metadata without downloading it. Dry runs report `final_filename` and `details`.

## [0.11.0]

### Added
- Agents can run a library through the Agent API / MCP, with preview, confirmation and undo. New: `POST /files/delete` (soft), `/files/{id}/rename`, `/files/merge`, `/files/bulk-update` (by filter, dry run count first), `/taxonomy/edit` (rename, update, move, merge, delete, reorder categories and tags), `/folders/edit` (rename, move, delete), `GET|PUT /style-guide`, `POST /queue/next-batch` (claim + taxonomy + style guide + examples in one call), `POST /activity/{id}/undo`, `POST /import/list` (pasted URLs or CSV), `GET /health`, `POST /export`, `GET /files/{id}/transcript`. MCP tools `motionbase_delete_files`, `rename_file`, `merge_files`, `edit_taxonomy`, `edit_folder`, `bulk_update`, `undo`, `next_batch`, `style_guide`, `get_transcript`, `import_list`, `health`, `export`.
- Safety: destructive operations need `confirm: true` (otherwise they return a preview with `needs_confirm`), every applied write has an `activity_id`, and delete/merge/rename/taxonomy/folder/style-guide changes are undoable through a journal of inverse steps (migration 9: `agent_activity.undo_json`).
- Flag for human review: updates take `flag: {reason, confidence}` instead of guessing; flagged files wait in the Inbox, appear as `status=flagged` and in the health check; History shows the reason.
- `GET /files/{id}/contact-sheet.jpg` accepts `start` and `end` to view a time range.
- Local speech-to-text, cached per file (table `transcripts`): the Docker image bundles whisper.cpp and the `base-q5_1` model (build args `WHISPER_MODEL`, `WHISPER_CPP_VERSION`; `WHISPER_MODEL=none` leaves it out). faster-whisper and openai-whisper are also supported outside Docker.
- `import_urls`/`import/list`: `multi_video: "import_all"` imports every clip of a multi-video post as one group.
- Category and tag order (`position`) controlled by agents; the agent taxonomy honours it.

## [0.10.0]

### Added
- MCP / Agent API for importing and cleaning up a library from a list of posts. `GET /files` (`motionbase_list_files`): `fields`, `compact=1` (one line per video), `export=csv`, `page_size`/`limit` up to 1000 (was 200), filters `has_source`, `source_post_id`, `duration_min`, `duration_max`, and `uploader` now also matches the uploader name by text.
- `PATCH /files/{id}`, `/files/bulk`, `/files/apply` (`motionbase_update_files`) can set `uploader` (original author), `upload_source`, `source_url`, `description` and `source_post_id`, with `dry_run`, a `source_changed` History entry and Undo. Migration 8 adds `files.uploader_name`, `description`, `source_post_id` and a cached `fingerprint`. File objects gain `description`, `source_url`, `source_post_id` and `uploader_account`; `uploader` is now the original author when one was set, otherwise the account name as before.
- `POST /import/urls` (`motionbase_import_urls`): per-item `items: [{url, uploader, description, source_post_id}]`, `dry_run`, `on_duplicate: skip | enrich | import_anyway` and `min_similarity`. Duplicates are matched by source URL / post id and by content after download (duration plus a perceptual hash of 5 frames), reported as `duplicate_of`, `duplicate_basis`, `similarity`. Posts with several videos fail per item with `error_code: "multi_video_post"`. Downloads now go through `MEDIA_DIR/.import-tmp` before entering the library.
- `GET /duplicates` (`motionbase_find_duplicates`): groups existing videos by content with a suggested keeper. `POST /match` (`motionbase_match_candidates`): nearest library videos, with similarity scores, to a URL, a server file or a library file.

### Changed
- `uploader=none` in the file list now means no account and no uploader name.

## [0.9.1]

### Added
- Agent API and MCP can import: `POST /import/urls` (up to 500 URLs via yt-dlp, background job, skips URLs already imported), `POST /import/folder` (folder on the server inside `MEDIA_DIR` or `IMPORT_DIR` / `IMPORT_ALLOWED_DIRS`; copy or hard-link, idempotent), `GET /import/jobs[/{id}]` with per-item status and errors. MCP tools `motionbase_import_urls`, `motionbase_import_folder`, `motionbase_import_job`. Migration 7 adds `files.source_url`. New env vars `IMPORT_DIR`, `IMPORT_ALLOWED_DIRS`.

### Fixed
- The scanner failed every scan on a file that was flagged missing and later reappeared (UNIQUE path); it is now restored.

## [0.9.0]

### Added
- Media groups (migration 6, additive): several clips become ONE grouped entry in the Library, e.g. the items of a multi-item LinkedIn post. Library: a stacked card with a "N clips" badge and the group title; select cards and use Group / Ungroup, card menu Rename group / Ungroup; delete, move, favorite, tag and mark reviewed on a group card act on all its clips (toasts say clips, with Undo). Player: a thumbnail strip with "Item 3 of 6", previous/next buttons and Alt+Left / Alt+Right to move within the group, Next skips the rest of the group, the Info tab shows the group name (inline rename) with Remove from group and Ungroup, and History shows grouping events. Existing multi-item imports (`[<post id>-<n>] ... (<n> of <total>)`) are grouped automatically by the migration. LinkedIn multi-item imports now create the group. Inbox, Trash, agent API, exports and `GET /api/files` without `collapse=1` still list every file.
- API: `GET /api/files?collapse=1` (one row per group, `group=<id>` for its members, `group_id`/`group_title`/`group_size`/`group_position` on files), `GET /api/files/{id}/next?collapse=1`, `POST /api/groups`, `GET|PATCH /api/groups/{id}`, `POST /api/groups/{id}/add|remove|ungroup`, and `expand_groups: true` on `POST /api/files/bulk` and `/api/files/trash` (both now also return `file_ids`). History events `grouped`, `ungrouped`, `group_renamed`. Agent file objects carry `group_id`, `group_title`, `group_position`, `group_size`. Export (CSV and JSON) adds `group_title` and `group_position`; restore re-creates groups from them (`groups_created` in the result).
- Optional self sign-up (migration 5, off by default, only when login is on): admins enable "Allow sign-ups" and "Require admin approval" (on by default) under Settings > Accounts. The sign-in page then offers "Create account". Sign-ups are always normal users, rate limited (5 per hour per IP, 50 per day overall, `429` with `Retry-After`) and audited (`signup`, `signup_approved`, `signup_rejected`). Pending accounts cannot sign in or use agent tokens; admins approve or reject them in the Users table (pending badge and count on the tab). New `POST /api/auth/signup`, `POST /api/users/{id}/approve|reject`; `GET /api/auth/status` returns `signups_enabled` and `signups_require_approval`; `GET /api/users` returns `pending` per user and `pending_count`. See `docs/ACCOUNTS.md`.
- Settings > Data tab (admin-only when login is on): export metadata (CSV/JSON), download a full zip, run server-side export jobs with live progress, and restore metadata from `metadata.json` with a dry run first. New `GET /api/export/estimate`.
- `GET /api/auth/directory`: any signed-in user can list accounts (id, display name, username, including disabled ones) so the Library's "Uploaded by" filter is complete for everyone.
- Data export and metadata restore (backend; `docs/EXPORT.md`), admin-only when login is on: `GET /api/export/metadata` (CSV or JSON, streamed, formula-injection-safe), `GET /api/export/download.zip` (streamed full export: videos in your folder layout, `metadata.csv`, `metadata.json`, `README.txt`; ZIP64 and no recompression), server-side export jobs under `/api/export/jobs` (zip or plain folder, progress, cancel, disk-space check, resumable download) written to the new `EXPORT_DIR` (default `DATA_DIR/exports`), and `POST /api/import/metadata` to restore tags, categories, folders, notes, favorites and review state from `metadata.json` (dry run, matches by path then filename + size, audited). Trash is excluded unless `include_trash=1`. New dependency: `archiver`.
- Web UI for accounts: a sign-in page (with rate-limit countdown), a Settings > Accounts tab (turn login on with first-run admin setup or an existing admin, my account, users table, audit log, turn off login), a user menu in the sidebar (change password, sign out), and admin-only controls hidden or disabled for normal users (Settings General, Trash purge, agent-activity revert, folder import, confirmation switch). Agent API tokens show only your own for users and an Owner column for admins.
- Library: uploader avatar and name on each card, sort by Uploader, an "Uploaded by" filter (kept in the URL as `uploader=<id>|none`), uploader in the Player Info tab and Inbox. Player: a History tab with a timeline of who changed what and when (agent changes carry an AI badge), ending with the upload entry.
- Optional accounts (migration 4), off by default. First-run setup creates an admin and turns login on; admins add users (admin or user role), reset passwords and disable accounts. Scrypt-hashed passwords, hashed 30-day sliding sessions in an HttpOnly cookie, login rate limit, same-origin checks on cookie-authenticated writes, an admin audit log (`/api/admin/audit`) and a recovery command (`node src/cli/reset-password.js`, with `--disable-login`). The Agent API and MCP keep bearer-token auth and work with login on or off. Agent tokens now belong to the user who created them. Details in `docs/ACCOUNTS.md`.
- Uploader tracking: files record who added them and how (`uploader`, `upload_source`); the file list filters by `uploader` and sorts by `sort=uploader`; agent file objects include the uploader's name and accept an `uploader` filter.
- Per-file History: `GET /api/files/{id}/history` lists who tagged, annotated, moved, favorited, reviewed, renamed, trashed, restored or reverted a file, including agent changes (shown as `<token> (agent)`).
- New environment variable `TRUST_PROXY=1` to use the real client address behind a reverse proxy.
- Delete with Undo: videos move to a Trash (soft delete, migration 3) from the Library (card menu and bulk bar) and the Player (button or Del key), with an Undo toast. The Trash page restores or permanently deletes (which also removes the file from the media folder, with confirmation). Trashed files are hidden from the Library, folder counts and the agent API, and the scanner won't re-import them.
- URL import: source details (author, link, platform, post date when the site provides it, and the description/caption) are saved into the file's Notes on download, without overwriting existing notes. For LinkedIn posts, yt-dlp leaves the author and date empty (the page now uses `VideoObject.creator`, which its extractor ignores), so MotionBase reads them, plus the full caption, from the post page itself, falling back to parsing the page title.
- MCP for any AI tool: MotionBase serves MCP over streamable HTTP at `/mcp` (same bearer tokens), plus a local stdio server (`mcp/`, also in the image at `/app/mcp`). Native tools over the Agent API, including contact sheets and frames as images. Setup in `docs/MCP.md` and in the Settings > Agent API guide (Connect an AI tab).
- Settings > Agent API: an in-app guide with what the API can and cannot do, copy-paste curl quick start, endpoint list and a ready-made agent prompt.
- Player: Page Up / Page Down step one frame back / forward; a folder button above the side-panel tabs (Shift+M).

### Changed
- Settings writes, cookies upload, permanent delete (purge), agent-activity revert and import-from-disk-structure are admin-only when login is on.
- The scan timer no longer keeps the Node process alive by itself.
- Sidebar: explicit collapse/expand button replaces the draggable-looking edge rail.

### Added
- Agent API at `/api/agent/v1` with hashed bearer tokens, frames and contact sheets, atomic dry-runnable bulk updates, queue leases and an activity log with revert. Documented in `docs/AGENT_API.md` with an OpenAPI spec.
- Virtual nested folders (database only), folder views in the Library, drag-and-drop onto folders, and optional import of the on-disk directory structure.
- Review tracking (`reviewed_at`, `reviewed_by`), tag provenance (user, agent, system) and an "AI-tagged / Needs review" workflow, with a setting to require your confirmation for agent changes.
- Tag category description and single/multiple selection mode; tag descriptions.
- Inbox triage page with a queue, preview, tags, folder and notes, keyboard shortcuts and undo.
- Add Media page (upload and URL import).
- Settings tabs: General, Appearance, Taxonomy, Folders, Agent API (tokens, confirmation switch, activity and revert).
- Command palette (Ctrl/Cmd+K), shortcuts dialog (`?`) and `g`-prefixed navigation chords.
- Versioned database migrations with an automatic backup before upgrading.
- Backend test suite (`npm test`).
- Cookies for URL import: the `/api/cookies` endpoint is now mounted, managed from Settings > General, and passed to `yt-dlp --cookies`.

### Changed
- Frontend rebuilt on React 19, Tailwind CSS v4 and shadcn/ui (Base UI, Remix icons); Library, Player and Settings redesigned, responsive down to 375px.
- Library uses infinite scrolling, shift-click range selection and undoable bulk actions.
- Theme can follow the system setting; animations respect "reduce motion".
- Confirmation prompts use AlertDialog.

### Removed
- The legacy Tailwind v3 styles and bridge classes, and the `lucide-react` dependency.

### Fixed
- Cookies route was never mounted, so uploaded cookies were ignored by URL import.

## [1.2.0]

Earlier releases (tagged 1.0.0 to 1.2.0, before the switch to pre-1.0 numbering): library, tagging, player, URL import and upload, GHCR image and Unraid install. See the git history.
