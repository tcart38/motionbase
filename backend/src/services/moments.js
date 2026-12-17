// Moments: named, taggable time ranges inside a clip. All writes go through here (UI routes now, agent
// endpoints later) so every change is validated, revision-checked, recorded in the file's history and in the
// activity log with a journal of inverse steps (undo through POST /api/activity/:id/revert).
import { HttpError } from './errors.js'
import { Journal } from './journal.js'
import { logActivity } from './activity.js'
import { recordEvent, truncate } from './history.js'

export const MAX_TITLE = 200
export const MAX_TEXT = 2000
export const MAX_TAGS = 30

// Feature flag (settings.moments_enabled). Turning it off hides the feature; no data is deleted.
export function momentsEnabled(db) {
  return db.prepare("SELECT value FROM settings WHERE key = 'moments_enabled'").get()?.value === 'true'
}
// On unless turned off: agent moments are accepted as they arrive instead of waiting for a person.
export function momentsAutoAccept(db) {
  return db.prepare("SELECT value FROM settings WHERE key = 'moments_auto_accept'").get()?.value !== 'false'
}

export function requireMoments(db) {
  if (!momentsEnabled(db)) throw new HttpError(404, 'Moments are turned off (Settings, General)', { code: 'moments_disabled' })
}

export const int = (v, name) => {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new HttpError(400, `${name} must be a whole number of milliseconds`)
  return v
}
export const text = (v, name, max, { required = false } = {}) => {
  if (v === undefined) return undefined
  if (v === null || (typeof v === 'string' && !v.trim())) {
    if (required) throw new HttpError(400, `${name} is required`)
    return null
  }
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string`)
  if (v.trim().length > max) throw new HttpError(400, `${name} is at most ${max} characters`)
  return v.trim()
}

export function getFile(db, fileId) {
  const f = db.prepare('SELECT id, filename, file_type, duration, media_rev, deleted_at FROM files WHERE id = ? AND is_missing = 0').get(fileId)
  if (!f || f.deleted_at) throw new HttpError(404, 'File not found')
  return f
}

// 0 <= start < end <= duration. Timed media only.
export function checkRange(file, start_ms, end_ms) {
  if (file.file_type !== 'video' || !(file.duration > 0)) throw new HttpError(422, 'Moments need a video with a known duration')
  const dur = Math.round(file.duration * 1000)
  if (start_ms < 0) throw new HttpError(400, 'start_ms must be 0 or more')
  if (end_ms <= start_ms) throw new HttpError(400, 'end_ms must be after start_ms')
  if (end_ms > dur) throw new HttpError(400, `end_ms is past the end of the clip (${dur} ms)`)
}

export function checkTags(db, tagIds) {
  if (!Array.isArray(tagIds) || tagIds.some((n) => !Number.isInteger(n))) throw new HttpError(400, 'tag_ids must be an array of tag ids')
  const ids = [...new Set(tagIds)]
  if (ids.length > MAX_TAGS) throw new HttpError(400, `At most ${MAX_TAGS} tags per moment`)
  if (!ids.length) return ids
  const rows = db.prepare(`SELECT t.id, t.category_id, c.name AS category, c.selection, c.is_system
    FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids)
  if (rows.length !== ids.length) throw new HttpError(400, `Unknown tag id(s): ${ids.filter((i) => !rows.some((r) => r.id === i)).join(', ')}`)
  const perCat = new Map()
  for (const r of rows) {
    if (r.is_system) throw new HttpError(422, `"${r.category}" is applied automatically and cannot be set on a moment`)
    if (r.selection === 'single') {
      if (perCat.has(r.category_id)) throw new HttpError(422, `"${r.category}" allows one tag per moment`)
      perCat.set(r.category_id, r.id)
    }
  }
  return ids
}

export function serializeMoment(db, row) {
  const file = db.prepare('SELECT f.media_rev,r.catalog_run FROM files f LEFT JOIN media_analysis_runs r ON r.id=? WHERE f.id=?').get(row.run_id ?? null, row.file_id)
  const tags = db.prepare(`SELECT mt.tag_id AS id, t.name, c.name AS category, mt.provenance, mt.confidence, mt.evidence, mt.review_state
    FROM moment_tags mt JOIN tags t ON t.id = mt.tag_id JOIN tag_categories c ON c.id = t.category_id
    WHERE mt.moment_id = ? AND (? != 'accepted' OR mt.review_state='accepted') ORDER BY c.name, t.name`).all(row.id, row.review_state)
  return {
    id: row.id, file_id: row.file_id, start_ms: row.start_ms, end_ms: row.end_ms, title: row.title,
    description: row.description, sound_cue: row.sound_cue, review_state: row.review_state, revision: row.revision,
    stale: file ? row.media_rev !== file.media_rev : false, // the file's bytes changed since this was marked
    catalog_run: file?.catalog_run ?? null,
    created_by: row.created_by_label, reviewed_by: row.reviewed_by_label, reviewed_at: row.reviewed_at,
    created_at: row.created_at, updated_at: row.updated_at, deleted_at: row.deleted_at, tags,
  }
}

export function listMoments(db, fileId, { includeDeleted = false } = {}) {
  getFile(db, fileId)
  const rows = db.prepare(`SELECT * FROM moments WHERE file_id = ? ${includeDeleted ? '' : 'AND deleted_at IS NULL'} ORDER BY start_ms, id`).all(fileId)
  return rows.map((r) => serializeMoment(db, r))
}

export function getMoment(db, id) {
  const row = db.prepare('SELECT * FROM moments WHERE id = ?').get(id)
  if (!row) throw new HttpError(404, 'Moment not found')
  return row
}

function setMomentTags(db, journal, momentId, tagIds, provenance) {
  const have = new Map(db.prepare('SELECT id, tag_id FROM moment_tags WHERE moment_id = ?').all(momentId).map((r) => [r.tag_id, r.id]))
  for (const [tagId, rowId] of have) {
    if (tagIds.includes(tagId)) continue
    journal.removed('moment_tags', rowId)
    db.prepare('DELETE FROM moment_tags WHERE id = ?').run(rowId)
  }
  for (const tagId of tagIds) {
    if (have.has(tagId)) continue
    const { lastInsertRowid } = db.prepare('INSERT INTO moment_tags (moment_id, tag_id, provenance) VALUES (?, ?, ?)').run(momentId, tagId, provenance)
    journal.created('moment_tags', Number(lastInsertRowid))
  }
}

// Runs fn in a transaction with a journal; records file history and one activity entry (undo journal).
function write(db, by, action, fileId, detail, fn) {
  return db.transaction(() => {
    const journal = new Journal(db)
    const out = fn(journal)
    recordEvent(db, fileId, by, action, detail)
    const activity_id = logActivity(db, { agent: { tokenId: by?.token_id ?? null, name: by?.label ?? null }, action, fileIds: [fileId], undo: journal, detail })
    return { ...out, activity_id }
  })()
}

export function createMoment(db, fileId, body, by) {
  const file = getFile(db, fileId)
  const start_ms = int(body.start_ms, 'start_ms'), end_ms = int(body.end_ms, 'end_ms')
  checkRange(file, start_ms, end_ms)
  const title = text(body.title, 'title', MAX_TITLE, { required: true })
  const description = text(body.description, 'description', MAX_TEXT) ?? null
  const sound_cue = text(body.sound_cue, 'sound_cue', MAX_TEXT) ?? null
  const tagIds = body.tag_ids === undefined ? [] : checkTags(db, body.tag_ids)
  return write(db, by, 'moment_created', fileId, { title: truncate(title, 120), start_ms, end_ms }, (journal) => {
    const { lastInsertRowid } = db.prepare(`INSERT INTO moments (file_id, start_ms, end_ms, title, description, sound_cue, media_rev, created_by, created_by_label)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(fileId, start_ms, end_ms, title, description, sound_cue, file.media_rev, by?.user_id ?? null, by?.label ?? null)
    const id = Number(lastInsertRowid)
    journal.created('moments', id)
    setMomentTags(db, journal, id, tagIds, 'user')
    return { moment: serializeMoment(db, getMoment(db, id)) }
  })
}

// body.revision (required) is the revision the editor last saw; a different one means someone else edited it.
export function updateMoment(db, id, body, by) {
  const cur = getMoment(db, id)
  if (cur.deleted_at) throw new HttpError(409, 'This moment was deleted; restore it first')
  if (!Number.isInteger(body.revision)) throw new HttpError(400, 'revision is required (the revision you last read)')
  if (body.revision !== cur.revision) throw new HttpError(409, 'This moment changed since you opened it', { code: 'stale_revision', current: serializeMoment(db, cur) })
  const file = getFile(db, cur.file_id)
  const next = {
    start_ms: body.start_ms === undefined ? cur.start_ms : int(body.start_ms, 'start_ms'),
    end_ms: body.end_ms === undefined ? cur.end_ms : int(body.end_ms, 'end_ms'),
    title: body.title === undefined ? cur.title : text(body.title, 'title', MAX_TITLE, { required: true }),
    description: body.description === undefined ? cur.description : text(body.description, 'description', MAX_TEXT),
    sound_cue: body.sound_cue === undefined ? cur.sound_cue : text(body.sound_cue, 'sound_cue', MAX_TEXT),
  }
  const rangeChanged = next.start_ms !== cur.start_ms || next.end_ms !== cur.end_ms
  if (rangeChanged) checkRange(file, next.start_ms, next.end_ms)
  const tagIds = body.tag_ids === undefined ? null : checkTags(db, body.tag_ids)
  return write(db, by, 'moment_updated', cur.file_id, { moment_id: id, title: truncate(next.title, 120), start_ms: next.start_ms, end_ms: next.end_ms }, (journal) => {
    journal.set('moments', id, ['start_ms', 'end_ms', 'title', 'description', 'sound_cue', 'revision', 'updated_at', 'media_rev'])
    db.prepare(`UPDATE moments SET start_ms = ?, end_ms = ?, title = ?, description = ?, sound_cue = ?, revision = revision + 1,
      media_rev = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(next.start_ms, next.end_ms, next.title, next.description, next.sound_cue, file.media_rev, id)
    if (tagIds) setMomentTags(db, journal, id, tagIds, 'user')
    return { moment: serializeMoment(db, getMoment(db, id)) }
  })
}

export function deleteMoment(db, id, by, { revision } = {}) {
  const cur = getMoment(db, id)
  if (cur.deleted_at) return { moment: serializeMoment(db, cur), activity_id: null }
  if (revision !== undefined && revision !== cur.revision) throw new HttpError(409, 'This moment changed since you opened it', { code: 'stale_revision', current: serializeMoment(db, cur) })
  return write(db, by, 'moment_deleted', cur.file_id, { moment_id: id, title: truncate(cur.title, 120) }, (journal) => {
    journal.set('moments', id, ['deleted_at', 'revision', 'updated_at'])
    db.prepare("UPDATE moments SET deleted_at = datetime('now'), revision = revision + 1, updated_at = datetime('now') WHERE id = ?").run(id)
    return { moment: serializeMoment(db, getMoment(db, id)) }
  })
}

export function restoreMoment(db, id, by) {
  const cur = getMoment(db, id)
  if (!cur.deleted_at) return { moment: serializeMoment(db, cur), activity_id: null }
  getFile(db, cur.file_id)
  return write(db, by, 'moment_restored', cur.file_id, { moment_id: id, title: truncate(cur.title, 120) }, (journal) => {
    journal.set('moments', id, ['deleted_at', 'revision', 'updated_at'])
    db.prepare("UPDATE moments SET deleted_at = NULL, revision = revision + 1, updated_at = datetime('now') WHERE id = ?").run(id)
    return { moment: serializeMoment(db, getMoment(db, id)) }
  })
}

// Used by tag merge / delete in agentOps: keep moment tags consistent and undoable.
export function mergeMomentTags(db, journal, srcId, dstId) {
  for (const r of db.prepare('SELECT * FROM moment_tags WHERE tag_id = ?').all(srcId)) {
    const dup = db.prepare('SELECT 1 FROM moment_tags WHERE moment_id = ? AND tag_id = ?').get(r.moment_id, dstId)
    if (dup) { journal.removed('moment_tags', r.id); db.prepare('DELETE FROM moment_tags WHERE id = ?').run(r.id) }
    else { journal.set('moment_tags', r.id, ['tag_id']); db.prepare('UPDATE moment_tags SET tag_id = ? WHERE id = ?').run(dstId, r.id) }
  }
}
export function removeMomentTags(db, journal, tagId) {
  for (const r of db.prepare('SELECT id FROM moment_tags WHERE tag_id = ?').all(tagId)) { journal.removed('moment_tags', r.id); db.prepare('DELETE FROM moment_tags WHERE id = ?').run(r.id) }
}
