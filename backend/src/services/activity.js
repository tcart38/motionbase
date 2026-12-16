import { HttpError } from './errors.js'
import { getPathMap } from './folders.js'
import { recordEvent } from './history.js'
import { audit } from './auth.js'
import { applyUndo } from './journal.js'

// Everything an agent write can change on a file; used for undo.
export function snapshotFile(db, fileId, pathMap = getPathMap(db)) {
  const f = db.prepare(`
    SELECT id, notes, folder_id, is_favorite, needs_tagging, reviewed_at, reviewed_by, agent_reviewed_at,
      uploader_name, upload_source, source_url, description, source_post_id,
      flagged_at, flag_reason, flag_confidence
    FROM files WHERE id = ?
  `).get(fileId)
  if (!f) return null
  const tags = db.prepare(`
    SELECT t.id, t.name, c.name AS category, ft.source, ft.confidence, ft.catalog_run
    FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id
    WHERE ft.file_id = ? ORDER BY c.name, t.name
  `).all(fileId)
  return { ...f, folder_path: f.folder_id ? pathMap.get(f.folder_id) ?? null : null, tags }
}

export function logActivity(db, { agent, action, fileIds = [], before = null, after = null, undo = null, detail = null }) {
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO agent_activity (token_id, agent_name, action, file_ids, before_json, after_json, undo_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    agent?.tokenId ?? null, agent?.name ?? null, action, JSON.stringify(fileIds),
    before ? JSON.stringify(before) : null,
    after ? JSON.stringify(after) : detail ? JSON.stringify(detail) : null,
    undo && !undo.empty ? undo.toJSON() : null
  )
  return Number(lastInsertRowid)
}

function summarize(row) {
  const file_ids = JSON.parse(row.file_ids)
  return {
    id: row.id, token_id: row.token_id, agent_name: row.agent_name, action: row.action,
    file_ids, file_count: file_ids.length, created_at: row.created_at, reverted_at: row.reverted_at,
    revertable: !!(row.before_json || row.undo_json) && !row.reverted_at,
  }
}

// Newest first; cursor = id of the last row of the previous page.
export function listActivity(db, { limit = 50, cursor } = {}) {
  const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50))
  const rows = db.prepare(`
    SELECT * FROM agent_activity ${cursor ? 'WHERE id < ?' : ''} ORDER BY id DESC LIMIT ?
  `).all(...(cursor ? [Number(cursor)] : []), lim + 1)
  const page = rows.slice(0, lim)
  return {
    activity: page.map(summarize),
    next_cursor: rows.length > lim ? page.at(-1).id : null,
  }
}

export function getActivity(db, id) {
  const row = db.prepare('SELECT * FROM agent_activity WHERE id = ?').get(id)
  if (!row) return null
  return {
    ...summarize(row),
    before: row.before_json ? JSON.parse(row.before_json) : null,
    after: row.after_json ? JSON.parse(row.after_json) : null,
  }
}

// Refuse a stale snapshot rather than overwriting edits made since the batch.
export function revertActivity(db, id, { by } = {}) {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM agent_activity WHERE id = ?').get(id)
    if (!row) throw new HttpError(404, 'Not found')
    if (!row.before_json && !row.undo_json) throw new HttpError(422, 'This activity entry cannot be reverted')
    if (row.reverted_at) throw new HttpError(409, 'Already reverted')

    const before = row.before_json ? JSON.parse(row.before_json) : {}
    const tagExists = db.prepare('SELECT 1 FROM tags WHERE id = ?')
    const after = row.after_json ? JSON.parse(row.after_json) : {}
    const paths = getPathMap(db)
    for (const id of Object.keys(before)) {
      const expected = after[id]
      // Older batches did not record tag provenance. Never invent it for a restored link.
      for (const t of expected?.tags ?? []) {
        t.confidence ??= null
        t.catalog_run ??= null
      }
      if (!expected || JSON.stringify(snapshotFile(db, Number(id), paths)) !== JSON.stringify(expected)) {
        throw new HttpError(409, `File ${id} changed after this batch. Later edits were preserved.`)
      }
    }
    let restored = 0
    for (const [fileId, snap] of Object.entries(before)) {
      if (!snap || !db.prepare('SELECT 1 FROM files WHERE id = ?').get(fileId)) continue
      const folderId = snap.folder_id && db.prepare('SELECT 1 FROM folders WHERE id = ?').get(snap.folder_id)
        ? snap.folder_id : null
      db.prepare(`
        UPDATE files SET notes = ?, folder_id = ?, is_favorite = ?, needs_tagging = ?,
          reviewed_at = ?, reviewed_by = ?, agent_reviewed_at = ? WHERE id = ?
      `).run(snap.notes, folderId, snap.is_favorite, snap.needs_tagging,
        snap.reviewed_at, snap.reviewed_by, snap.agent_reviewed_at, fileId)
      // Source metadata is only in snapshots taken since 0.10.0; older entries leave it alone.
      if ('uploader_name' in snap) {
        db.prepare('UPDATE files SET uploader_name = ?, upload_source = ?, source_url = ?, description = ?, source_post_id = ? WHERE id = ?')
          .run(snap.uploader_name, snap.upload_source, snap.source_url, snap.description, snap.source_post_id, fileId)
      }
      if ('flagged_at' in snap) db.prepare('UPDATE files SET flagged_at = ?, flag_reason = ?, flag_confidence = ? WHERE id = ?').run(snap.flagged_at, snap.flag_reason, snap.flag_confidence, fileId)
      const prior = new Set(snap.tags.map((t) => t.id))
      const current = new Set(after[fileId].tags.map((t) => t.id))
      for (const tag of current) {
        if (!prior.has(tag)) db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?').run(fileId, tag)
      }
      for (const t of snap.tags) {
        if (current.has(t.id)) continue
        if (!tagExists.get(t.id)) throw new HttpError(409, 'Cannot restore a deleted tag')
        db.prepare('INSERT INTO file_tags (file_id, tag_id, source, confidence, catalog_run) VALUES (?, ?, ?, ?, ?)')
          .run(fileId, t.id, t.source, t.confidence ?? null, t.catalog_run ?? null)
      }
      recordEvent(db, Number(fileId), by, 'reverted', { activity_id: id, action: row.action, agent: row.agent_name })
      restored++
    }
    db.prepare("UPDATE agent_activity SET reverted_at = datetime('now') WHERE id = ?").run(id)
    audit(db, by && { user_id: by.user_id, label: by.label }, 'activity_reverted', { activity_id: id, files: restored })
    if (row.action === 'files.review') {
      for (const fileId of JSON.parse(row.file_ids)) {
        recordEvent(db, fileId, by, 'reverted', { activity_id: id, action: row.action })
        restored++
      }
    }
    // Apply journalled operations last so a failed database write cannot strand a renamed file.
    if (row.undo_json) applyUndo(db, row.undo_json)
    return { reverted: true, files_restored: restored }
  })()
}
