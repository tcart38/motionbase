# Moments (preview, off by default)

A moment is a named, taggable time range inside a clip, for example "Pill typography, 18.23 s to 19.17 s". Whole-clip labels stay in the normal tags; a moment carries only what is true of its own range.

Turn it on under Settings, General, "Moments (preview)" (admin), or `PUT /api/settings {"moments_enabled": true}`. While it is off, every moment route answers `404 {"code": "moments_disabled"}`. Turning it off deletes nothing.

## Rules
- Times are whole milliseconds on media time: `0 <= start_ms < end_ms <= duration`. Videos with a known duration only. Ranges may overlap.
- Tags are existing tags (not the automatic system categories). Single-select categories allow one tag per moment.
- Every edit sends the `revision` it last read. A different current revision answers `409 {"code": "stale_revision", "current": {...}}`.
- Delete is soft (`deleted_at`) and reversible with restore. Deleting a file for good removes its moments.
- `stale: true` on a moment means the file's bytes changed after it was marked (see media revision); its range may no longer fit.
- Every change is written to the file's history (`moment_created`, `moment_updated`, `moment_deleted`, `moment_restored`) and the activity log, and can be undone with `POST /api/activity/{id}/revert` (admin). Agent tag merges and deletions carry moment tags along and undo with the same journal.

## API (session login)
| Method | Path | |
|---|---|---|
| GET | `/api/files/{id}/moments?include_deleted=1` | list a file's moments |
| POST | `/api/files/{id}/moments` | `{start_ms, end_ms, title, description?, sound_cue?, tag_ids?}` |
| GET | `/api/moments/{id}` | one moment |
| PATCH | `/api/moments/{id}` | `{revision, ...fields, tag_ids?}` |
| DELETE | `/api/moments/{id}?revision=n` | soft delete |
| POST | `/api/moments/{id}/restore` | |

## In the player
With the flag on, a video's page has a Moments tab and these controls under the timeline:

| Key | |
|---|---|
| `I` / `O` | mark in / out at the current time (amber bar on the timeline; saved moments show in blue) |
| `P` | play the selection once; the Loop selection toggle loops it. It stops at the out point and follows the current speed |
| Save moment | opens the form with the selection filled in (times can be typed as `18.23`, `0:18.230`, `1:02:03.5`, or taken from the playhead) |

Click a moment to play just that range. The link button copies `/player/{id}?...&start_ms=18230&end_ms=19170`: it keeps the current Library filters, never contains the media URL, and is clamped to the clip when opened. Next, previous, back and group links drop `start_ms` / `end_ms`. Deleting shows an Undo toast.

## Search
`GET /api/moments/search?q=pill typography&moment_tags=3,9&...` (session) and `GET /api/agent/v1/moments/search` (agent).

- Every word in `q` and every tag condition must hold on the **same moment**. A word matches the moment's title, description, sound cue or one of its tag names; `moment_tags` are tag ids, OR within a category and AND across categories.
- All other filters (`folder`, `tags`, `favorites`, `status`, `duration_min/max`, ...) are whole-clip conditions. They only narrow which files are looked at; `tags` here means tags on the file, not on the moment.
- Only accepted, undeleted moments are searched. Files come newest first (cursor paging), each with its matching moments and `matched` (which words and tags hit, so a UI can say why).
- Plain file search (`search=`) also matches the file's description and original uploader, and, while Moments is on, the titles, descriptions and sound cues of its accepted moments.

## Agents
Read: `GET /api/agent/v1/files/{id}/moments`, `GET /api/agent/v1/moments/search`, MCP `motionbase_get_moments` and `motionbase_search_moments`. Agents cannot create or edit real moments; they **propose** (below).

## Proposals: agents suggest, people decide
`POST /api/agent/v1/files/{id}/analysis-proposals` (MCP `motionbase_propose_moments`) records what an agent saw as **drafts**:

- `moments`: `start_ms`, `end_ms`, `title`, optional `description`, `sound_cue`, `tags` (existing tag ids or `"Category/name"`; unknown tags are skipped, never created), `confidence` (0 to 1) and `evidence`.
- `fields`: a suggested file `description`.
- `measurements`: `name`, `value`, `unit` and the `method` used. These are facts, shown apart from suggestions, and need no review.
- Needs an `idempotency_key` (resending it returns the first result). `dry_run: true` validates and previews. Pass the file's `media_rev` and a changed file answers `409 stale_media_rev`. At most 50 of each per request. Run details (`provider`, `model`, `prompt_version`, `input_modes`) are kept with the run.
- A proposal **never marks the file reviewed**, never touches its tags or status, and is invisible to search, export and `GET /files/{id}/moments` until a person accepts it.
- Identical proposals are not recorded twice. If a person rejected one, the same thing submitted again comes back as `skipped` with `previously_rejected` (same range and title, ignoring case and spacing) until someone reopens it. An agent can read decisions with `GET /files/{id}/analysis-proposals` (MCP `motionbase_get_proposals`).
- The whole submission is one undoable activity entry.

Reviewers see them in the Inbox (right-hand panel, plus a count in the header) and in the player's Moments tab. Each row shows the suggested range and tags, an Audition button, Edit bounds, and tag checkboxes; a suggested description is shown next to the current one. Accept selected makes the moment real (and applies the chosen tags), Reject hides it (kept so identical retries stay skipped), Reopen puts a rejected one back. Accepting a clip that was already reviewed works the same: the file's review state is never changed. Decisions go through `POST /api/files/{id}/proposals/decide` and can be undone from the toast (admins) or the activity log.

The server does not call a model itself; agents bring their own and submit the result.

## Library, frames and export
- Library has a Files / Moments switch (URL `mview=moments`, so Back returns to the same search). The search box holds the moment words, the tag picker next to the switch holds moment tags, and the filters above are whole-clip filters. Results are files with their matching moments as time chips and a line saying what matched (`Matched: pill (title), typography (tag)`); a chip opens the player at that range. Clips of one media group stay separate.
- Each moment has a representative frame (the middle of its range): `GET /api/moments/{id}/frame.jpg?width=320`.
- Export `metadata.json` (format_version 3) carries accepted moments; restore re-creates the ones that fit and are not already there (see EXPORT.md). Nothing is overwritten, and the dry run reports the same counts.

