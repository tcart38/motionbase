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

Not built yet: the player controls and panel, Moments search, agent/MCP endpoints, AI proposals (tables exist, unused), export and restore of moments.
