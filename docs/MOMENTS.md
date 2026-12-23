# Moments (preview, off by default)

A moment is a named, taggable time range inside a clip, for example "Pill typography, 18.23 s to 19.17 s". Whole-clip labels stay in the normal tags; a moment carries only what is true of its own range.

Turn it on under Settings, AI, "Use moments" (admin), or `PUT /api/settings {"moments_enabled": true}`. While it is off, every moment route answers `404 {"code": "moments_disabled"}`. Turning it off deletes nothing.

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
Read: `GET /api/agent/v1/files/{id}/moments`, `GET /api/agent/v1/moments/search`, MCP `motionbase_get_file` with `include: ["moments"]` and `motionbase_search_moments`. Agents cannot create or edit real moments; they **propose** (below).

## Proposals: agents suggest, people decide
`POST /api/agent/v1/files/{id}/analysis-proposals` (Agent API only; MCP agents submit Moments with `motionbase_catalog_submit`) records what an agent saw. **By default moments and their tags are accepted immediately** (setting `moments_auto_accept`); with it off they are saved as **drafts**. The description below of drafts and review applies to that case, and to suggested file descriptions, which always wait for a person:

- `moments`: `start_ms`, `end_ms`, `title`, optional `description`, `sound_cue`, `tags` (existing tag ids or `"Category/name"`; unknown tags are skipped, never created), `confidence` (0 to 1) and `evidence`.
- `fields`: a suggested file `description`.
- `measurements`: `name`, `value`, `unit` and the `method` used. These are facts, shown apart from suggestions, and need no review.
- Needs an `idempotency_key` (resending it returns the first result). `dry_run: true` validates and previews. Pass the file's `media_rev` and a changed file answers `409 stale_media_rev`. At most 50 of each per request. Run details (`provider`, `model`, `prompt_version`, `input_modes`) are kept with the run.
- A proposal **never marks the file reviewed**, never touches its tags or status, and is invisible to search, export and `GET /files/{id}/moments` until a person accepts it.
- Identical proposals are not recorded twice for the same media revision. If a person rejected one, the same thing submitted again comes back as `skipped` with `previously_rejected` (same range and title, ignoring case and spacing) until someone reopens it. An agent can read decisions with `GET /files/{id}/analysis-proposals` (MCP `motionbase_get_file` with `include: ["suggestions"]`).
- The whole submission is one undoable activity entry.

Reviewers see them in the player's Moments tab and, while the file waits under Review, in its right-hand panel (the header counts all files with suggestions). Each row shows the suggested range and tags, an Audition button, Edit bounds, and tag checkboxes; a suggested description is shown next to the current one. Accept selected makes the moment real (and applies the chosen tags), Reject hides it (kept so identical retries stay skipped), Reopen puts a rejected one back. Accepting a clip that was already reviewed works the same: the file's review state is never changed. Decisions go through `POST /api/files/{id}/proposals/decide` and can be undone from the toast (admins) or the activity log.

The server does not call a model itself; agents bring their own and submit the result.

## Moments from tagging

When Moments is already enabled, every tagging run proposes them. This leaves global settings and existing runs unchanged. A catalog-only token can propose ranges only through `motionbase_catalog_submit` on its active lease. The separate proposal endpoint remains restricted to full-access tokens.

Review the complete original once. Include a `moments` array in the same decision as the whole-video tags, viewing evidence and AI description. An empty array means the reviewer looked for useful ranges and found none. Up to 50 ranges are supported per decision. Each needs integer millisecond bounds within the original duration, a title, description, evidence and its own confidence from 0 to 1. The sound or timing cue and tag list are optional. For example, one entry could be

```json
{
  "start_ms": 1050,
  "end_ms": 2800,
  "title": "Letterforms wipe into the wordmark",
  "description": "Stretched glyphs move left in sequence, revealing the logo through the counters.",
  "sound_cue": "The final letter settles on the second beat.",
  "tags": ["Technique/Wipe"],
  "confidence": 0.93,
  "evidence": "At 1.6s the circles in the first two letters expose the next layer."
}
```

The preview validates the entire decision and rolls it back. Committing writes tags, AI content and draft proposals together. The server binds the drafts to the run, file and original revision. Overlaps are allowed. Existing manual Moments and prior decisions with matching bounds and normalized titles suppress duplicates. Replacement footage gets its own review. A stale catalog proposal can be rejected, but cannot be accepted against replacement footage.

1. Review whole-video tag suggestions first. When you approve a name or merge an alias, matching labels on that video's unedited pending drafts become selectable. Unknown labels are retained in `unresolved_tags` and never create vocabulary on their own. If you accept a Moment first, unresolved labels stay in its proposal history. Add the tags manually later if needed.
2. Open the video under Review. Open the suggestions for the run, audition the range, edit it if needed, choose tags and accept or reject. The same proposals appear in the player, and under Review while the file is still there. Each identifies its source through `run.catalog_run`. Accepted Moments return `catalog_run` in the session API. These proposals never write to the source caption.
3. Check pending, accepted and rejected counts separately from the video queue. A successful analysis may have zero drafts, or drafts awaiting a person. With `moments_auto_accept` on (the default) they are accepted on arrival; delete any you do not want, and they will not be proposed again. Undo run also removes automatically accepted moments nobody has edited.

**Undo run** withdraws only pristine pending proposals and their draft tag links. The file audit retains the withdrawn ranges and evidence without creating searchable content. Accepted or rejected decisions, separately edited or reopened drafts and manual Moments remain. Use the player for any further changes. Undoing a review through activity history fails if someone has edited the Moment since that decision. The catalog submission uses run undo exclusively, avoiding a second activity action that could delete decisions.

## Library, frames and export
- Library has a Files / Moments switch (URL `mview=moments`, so Back returns to the same search). The search box holds the moment words, the tag picker next to the switch holds moment tags, and the filters above are whole-clip filters. Results are files with their matching moments as time chips and a line saying what matched (`Matched: pill (title), typography (tag)`); a chip opens the player at that range. Clips of one media group stay separate.
- Each moment has a representative frame (the middle of its range): `GET /api/moments/{id}/frame.jpg?width=320`.
- Export `metadata.json` (format_version 3) carries accepted moments; restore re-creates the ones that fit and are not already there (see EXPORT.md). Nothing is overwritten, and the dry run reports the same counts.

