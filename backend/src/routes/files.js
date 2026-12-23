import { similar } from '../services/visualSimilarity.js'
import { Router } from 'express'
import { createReadStream, statSync, renameSync, lstatSync, rmSync } from 'fs'
import path from 'path'
import { getDb } from '../db/index.js'
import { orderBy, sortKeys, keySelect, afterKeys, encodeCursor, decodeCursor, buildFileFilter, attachTags, getFileWithTags, collapsedSource, AI_REVIEW_SQL, TO_REVIEW_SQL } from '../services/fileQuery.js'
import { config } from '../config.js'
import { HttpError } from '../services/errors.js'
import { applyFileUpdate, renameTarget, validateChanges } from '../services/fileMutations.js'
import { Journal } from '../services/journal.js'
import { logActivity } from '../services/activity.js'
import { requireAdmin } from '../middleware/session.js'
import { actorFromReq, recordEvent, getHistory } from '../services/history.js'
import { audit, userActor } from '../services/auth.js'
import { expandGroups, dissolveIfSmall } from '../services/groups.js'
import { sendFile } from '../services/rangeStream.js'
import { mimeFor } from '../services/downloadLinks.js'
import { resolveReview } from '../services/catalog/catalog.js'
import { fileState, setNeverTag } from '../services/ai/queue.js'
import { engineState, stopCurrent } from '../services/ai/tagger.js'
import { getCuts } from '../services/ai/background.js'
import { getTranscript, peekTranscript } from '../services/transcribe.js'

const truthy = (v) => v === true || v === 1 || ['1', 'true', 'yes'].includes(String(v).toLowerCase())

const router = Router()

const videoById = (db, id) => {
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
  if (!file) throw new HttpError(404, 'Not found')
  if (file.file_type !== 'video') throw new HttpError(422, 'Only videos have this')
  return file
}

// GET /api/files?view=all|inbox&tags=1,2,3&sort=date_added&order=desc&page=1&limit=50
router.get('/', (req, res) => {
  const db = getDb()
  const {
    view = 'all',
    tags = '',
    sort = 'date_added',
    order = 'desc',
    page = '1',
    limit = '50',
    search = '',
    favorites = '',
    untagged = '',
    folder = '',
    subfolders = '',
    status = '',
    source = '',
    trash = '',
    uploader = '',
    group = '',
    collapse = '',
    duration_min: durationMin = '',
    duration_max: durationMax = '',
  } = req.query

  const limitVal = Math.max(1, Math.min(500, parseInt(limit, 10) || 50))
  const { where, params: allParams } = buildFileFilter(db, { view, tags, search, favorites, untagged, folder, subfolders, status, source, trash, uploader, group, durationMin, durationMax })
  const collapsed = truthy(collapse)
  // A group's members list in their group order
  const sortName = group !== '' && !collapsed ? 'group' : sort
  const ord = orderBy(sortName, order)
  const c = collapsed ? collapsedSource(db, where) : null
  const from = c ? c.from : `files f WHERE ${where}`
  const extra = view === 'inbox' ? `, ${AI_REVIEW_SQL} AS ai_waiting` : ''
  const withSql = c ? `${c.with} ` : ''

  // keyset=1: cursor paging. The cursor is the previous page's last row, so a row that arrives, changes or
  // leaves between requests can shift neither a skip nor a repeat into the following pages. Without it: page/offset.
  const keyset = truthy(req.query.keyset)
  let total, rows, next_cursor
  if (keyset) {
    let afterSql = '', afterParams = []
    if (req.query.cursor) {
      const after = afterKeys(sortName, order, decodeCursor(req.query.cursor))
      if (!after) return res.status(400).json({ error: 'Invalid cursor' })
      afterSql = ` AND ${after.sql}`
      afterParams = after.params
    } else {
      total = db.prepare(`${withSql}SELECT COUNT(*) AS total FROM ${from}`).get(...allParams).total
    }
    const sel = `${withSql}SELECT f.*${extra}, ${keySelect(sortName, order)} FROM ${from}${afterSql} ORDER BY ${ord} LIMIT ?`
    rows = db.prepare(sel).all(...allParams, ...afterParams, limitVal + 1)
    const more = rows.length > limitVal
    rows = rows.slice(0, limitVal)
    const nKeys = sortKeys(sortName, order).length
    const lastKeys = rows.length ? Array.from({ length: nKeys }, (_, i) => rows.at(-1)[`_k${i}`]) : null
    next_cursor = more && lastKeys ? encodeCursor(lastKeys) : null
    for (const r of rows) for (let i = 0; i < nKeys; i++) delete r[`_k${i}`]
  } else {
    const offset = (Math.max(1, parseInt(page, 10) || 1) - 1) * limitVal
    total = db.prepare(`${withSql}SELECT COUNT(*) AS total FROM ${from}`).get(...allParams).total
    rows = db.prepare(`${withSql}SELECT f.*${extra} FROM ${from} ORDER BY ${ord} LIMIT ? OFFSET ?`).all(...allParams, limitVal, offset)
  }

  const files = attachTags(db, rows)

  res.json(keyset ? { files, ...(total !== undefined ? { total } : {}), next_cursor, limit: limitVal } : { files, total, page: parseInt(page, 10) || 1, limit: limitVal })
})

// GET /api/files/counts -> { inbox, needs_review, total }
// inbox = not yet confirmed by a person (includes files an agent reviewed that await confirmation).
router.get('/counts', (req, res) => {
  const db = getDb()
  const one = (where) => db.prepare(`SELECT COUNT(*) AS n FROM files f WHERE f.is_missing = 0 AND f.deleted_at IS NULL ${where}`).get().n
  res.json({
    inbox: one('AND ' + TO_REVIEW_SQL),
    needs_review: one('AND f.reviewed_at IS NULL AND f.agent_reviewed_at IS NOT NULL'),
    total: one(''),
    trash: db.prepare('SELECT COUNT(*) AS n FROM files WHERE is_missing = 0 AND deleted_at IS NOT NULL').get().n,
  })
})

// GET /api/files/duration-range -> { min, max } seconds across live videos (null when none have a duration).
// Bounds for the Library duration slider.
router.get('/duration-range', (req, res) => {
  const r = getDb().prepare(
    "SELECT MIN(duration) AS min, MAX(duration) AS max FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND file_type = 'video' AND duration > 0"
  ).get()
  res.json({ min: r.min ?? null, max: r.max ?? null })
})

// POST /api/files/trash { file_ids: [..<=500], deleted: true|false }
// Soft delete (default) or restore. Nothing is removed from disk; the scanner keeps ignoring trashed files.
router.post('/trash', (req, res) => {
  const db = getDb()
  const { deleted = true, expand_groups } = req.body || {}
  let { file_ids } = req.body || {}
  if (!Array.isArray(file_ids) || file_ids.length === 0 || file_ids.length > 500 || !file_ids.every(Number.isInteger)) {
    throw new HttpError(400, 'file_ids must be 1-500 integers')
  }
  // expand_groups: acting on one member of a group acts on all of its live (or, for a restore, trashed) members
  if (truthy(expand_groups)) {
    file_ids = expandGroups(db, file_ids, { live: !!deleted })
    if (file_ids.length > 500) throw new HttpError(413, 'At most 500 files per request')
  }
  const stamp = deleted ? new Date().toISOString() : null
  const updated = db.transaction(() => {
    const upd = db.prepare('UPDATE files SET deleted_at = ? WHERE id = ?')
    const by = actorFromReq(req)
    let n = 0
    for (const id of file_ids) {
      const f = db.prepare('SELECT deleted_at FROM files WHERE id = ?').get(id)
      if (!f) throw new HttpError(404, `File ${id} not found`)
      n += upd.run(stamp, id).changes
      if (!!f.deleted_at !== !!deleted) recordEvent(db, id, by, deleted ? 'trashed' : 'restored')
    }
    return n
  })()
  res.json({ updated, deleted: !!deleted, file_ids })
})

// POST /api/files/purge { file_ids } or { all: true }
// Permanently deletes TRASHED files: removes the media file from disk, its thumbnail/frames and the record.
// If the media folder is read-only the file stays in the Trash and is reported under `failed`.
router.post('/purge', requireAdmin, (req, res) => {
  const db = getDb()
  const { file_ids, all } = req.body || {}
  let rows
  if (all === true) {
    rows = db.prepare('SELECT * FROM files WHERE deleted_at IS NOT NULL').all()
  } else {
    if (!Array.isArray(file_ids) || file_ids.length === 0 || file_ids.length > 500 || !file_ids.every(Number.isInteger)) {
      throw new HttpError(400, 'file_ids must be 1-500 integers, or pass all: true')
    }
    rows = file_ids.map((id) => db.prepare('SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL').get(id)).filter(Boolean)
  }
  const purged = []
  const failed = []
  for (const file of rows) {
    try {
      rmSync(file.filepath, { force: true })
    } catch (err) {
      failed.push({ id: file.id, filename: file.filename, error: err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM' ? 'Media folder is read-only' : err.message })
      continue
    }
    db.prepare('DELETE FROM files WHERE id = ?').run(file.id)
    if (file.group_id) dissolveIfSmall(db, file.group_id, actorFromReq(req), { countTrashed: true })
    try { rmSync(file.thumbnail_path || path.join(config.thumbnailsDir, `${file.id}.jpg`), { force: true }) } catch {}
    try { rmSync(path.join(config.framesDir, String(file.id)), { recursive: true, force: true }) } catch {}
    purged.push(file.id)
  }
  if (purged.length || failed.length) {
    audit(db, userActor(req.user), 'purge', {
      count: purged.length, failed: failed.length,
      files: rows.filter((f) => purged.includes(f.id)).slice(0, 200).map((f) => ({ id: f.id, filename: f.filename })),
    })
  }
  res.json({ purged: purged.length, failed })
})

// POST /api/files/bulk
// { file_ids: [..<=500], add_tag_ids, remove_tag_ids, folder_id (null = unfile), is_favorite, mark_reviewed }
// Applied atomically: either every file is updated or none.
router.post('/bulk', (req, res) => {
  const db = getDb()
  const { file_ids, add_tag_ids, remove_tag_ids, folder_id, is_favorite, mark_reviewed, expand_groups } = req.body
  if (!Array.isArray(file_ids) || file_ids.length === 0) throw new HttpError(400, 'file_ids must be a non-empty array')
  if (file_ids.length > 500) throw new HttpError(413, 'At most 500 files per request')
  let ids = [...new Set(file_ids.map(Number))]
  if (ids.some((n) => !Number.isInteger(n))) throw new HttpError(400, 'file_ids must be integers')
  // expand_groups: each id stands for all live members of its group
  if (truthy(expand_groups)) {
    ids = expandGroups(db, ids)
    if (ids.length > 500) throw new HttpError(413, 'At most 500 files per request')
  }

  const changes = { add_tag_ids, remove_tag_ids, folder_id, is_favorite, mark_reviewed: mark_reviewed || undefined }
  validateChanges(db, changes)

  const by = actorFromReq(req)
  const reviewed = []
  const journal = new Journal(db)
  const activity_id = db.transaction(() => {
    for (const id of ids) {
      const file = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
      if (!file) throw new HttpError(404, `File ${id} not found`)
      if (mark_reviewed && file.reviewed_at == null) {
        journal.set('files', id, ['needs_tagging', 'reviewed_at', 'reviewed_by', 'agent_reviewed_at', 'flagged_at', 'flag_reason', 'flag_confidence'])
        reviewed.push(id)
      }
      applyFileUpdate(db, file, file.reviewed_at == null ? changes : { ...changes, mark_reviewed: false }, { by })
    }
    if (reviewed.length) return logActivity(db, {
      agent: { name: by.label }, action: 'files.review', fileIds: reviewed, undo: journal, detail: { user_id: by.user_id },
    })
  })()
  res.json({ updated: ids.length, file_ids: ids, activity_id })
})

// GET /api/files/:id/history -> { events: [{id, action, actor:{user_id,label}, detail, created_at}], uploaded:{at, by, source} }
router.get('/:id/history', (req, res) => {
  const h = getHistory(getDb(), Number(req.params.id), { limit: req.query.limit })
  if (!h) return res.status(404).json({ error: 'Not found' })
  res.json(h)
})

// What AI did with this video, and what it still asks about.
router.get('/:id/ai', (req, res) => res.json(fileState(getDb(), videoById(getDb(), req.params.id))))

// Accept (some of) the suggestions, or decline them all. choices[i] is accept, skip or merge, in the order of `proposals`.
router.post('/:id/ai-review', (req, res) => {
  const db = getDb()
  const file = videoById(db, req.params.id)
  const { run_id, choices, ai_description, decline, keep_name } = req.body
  if (choices !== undefined && !Array.isArray(choices)) throw new HttpError(400, 'choices must be a list')
  const result = resolveReview(db, run_id, file.id, decline !== true, actorFromReq(req), choices, ai_description, keep_name === true)
  res.json({ added: result.added, file: getFileWithTags(db, file.id) })
})

router.get('/:id/transcript', async (req, res, next) => {
  try { res.json(await peekTranscript(getDb(), videoById(getDb(), req.params.id))) }
  catch (error) { next(error) }
})

// Starts transcribing (again) and answers at once; the page polls the GET above.
router.post('/:id/transcript', (req, res) => {
  const db = getDb()
  const file = videoById(db, req.params.id)
  getTranscript(db, file, { refresh: true }).catch((err) => console.error(`Transcript for file ${file.id}:`, err.message))
  res.status(202).json({ status: 'running' })
})

router.get('/:id/scenes', async (req, res, next) => {
  try { res.json({ cuts: await getCuts(getDb(), videoById(getDb(), req.params.id)) }) }
  catch (error) { next(error) }
})

router.post('/:id/similar', async (req,res,next) => {
  try { res.json(await similar(getDb(), Number(req.params.id), req.body.mode)) }
  catch (error) { next(error) }
})

router.get('/:id', (req, res) => {
  const file = getFileWithTags(getDb(), req.params.id)
  if (!file) return res.status(404).json({ error: 'Not found' })
  res.json(file)
})

// GET /api/files/:id/next — id of the next file in the current filtered/sorted view (wraps around).
// collapse=1 steps over groups: the rest of the current file's group is skipped.
router.get('/:id/next', (req, res) => {
  const db = getDb()
  const { view = 'all', tags = '', sort = 'date_added', order = 'desc', search = '', favorites = '', untagged = '', folder = '', subfolders = '', status = '', source = '', trash = '', uploader = '', collapse = '', duration_min: durationMin = '', duration_max: durationMax = '' } = req.query

  const { where, params } = buildFileFilter(db, { view, tags, search, favorites, untagged, folder, subfolders, status, source, trash, uploader, durationMin, durationMax })
  const collapsed = truthy(collapse)
  const c = collapsed ? collapsedSource(db, where) : null
  const extra = view === 'inbox' ? `, ${AI_REVIEW_SQL} AS ai_waiting` : ''
  const withSql = c ? `${c.with} ` : ''
  const from = c ? c.from : `files f WHERE ${where}`

  const total = db.prepare(`${withSql}SELECT COUNT(*) AS total FROM ${from}`).get(...params).total
  if (total === 0) return res.status(404).json({ error: 'No files match the current filter' })

  // Key values of the current position. For a collapsed view a file that is another member of a group
  // stands for the group's entry. A file that no longer matches the filter (just reviewed, say) still has a
  // position, so "next" lands on its neighbour instead of jumping back to the start.
  const curId = Number(req.params.id)
  const nKeys = sortKeys(sort, order).length
  const keyCols = keySelect(sort, order)
  let cur = c ? db.prepare(`${withSql}SELECT ${keyCols} FROM ${from} AND f.id = ?`).get(...params, curId) : null
  if (!cur && c) {
    const gid = db.prepare('SELECT group_id FROM files WHERE id = ?').get(curId)?.group_id
    if (gid) cur = db.prepare(`${withSql}SELECT ${keyCols} FROM ${from} AND f.group_id = ?`).get(...params, gid)
  }
  if (!cur) cur = db.prepare(`SELECT ${keyCols} FROM files f WHERE f.id = ?`).get(curId)

  const first = () => db.prepare(`${withSql}SELECT f.id FROM ${from} ORDER BY ${orderBy(sort, order)} LIMIT 1`).get(...params)
  let next = null
  if (cur) {
    const after = afterKeys(sort, order, Array.from({ length: nKeys }, (_, i) => cur[`_k${i}`]))
    next = db.prepare(`${withSql}SELECT f.id FROM ${from} AND ${after.sql} ORDER BY ${orderBy(sort, order)} LIMIT 1`).get(...params, ...after.params)
  }
  res.json({ nextId: (next ?? first()).id, total })
})

// PATCH /api/files/:id — update needs_tagging, tags, or filename
router.patch('/:id', (req, res) => {
  const db = getDb()
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id)
  if (!file) return res.status(404).json({ error: 'Not found' })

  const { needs_tagging, tag_ids, filename, is_favorite, notes, folder_id, mark_reviewed, no_ai } = req.body
  if (no_ai !== undefined && typeof no_ai !== 'boolean') throw new HttpError(400, 'no_ai must be a boolean')

  const changes = { needs_tagging, tag_ids, is_favorite, notes, folder_id, mark_reviewed }
  validateChanges(db, changes)
  const target = filename === undefined ? null : renameTarget(db, file, filename)
  const by = actorFromReq(req)
  let moved = false
  try {
    db.transaction(() => {
      if (no_ai !== undefined) setNeverTag(db, file.id, no_ai)
      applyFileUpdate(db, file, changes, { by })
      if (!target || target.to === file.filepath) return
      renameSync(file.filepath, target.to)
      moved = true
      db.prepare('UPDATE files SET filename = ?, filepath = ? WHERE id = ?').run(target.name, target.to, file.id)
      recordEvent(db, file.id, by, 'renamed', { from: file.filename, to: target.name })
    })()
  } catch (err) {
    if (moved) renameSync(target.to, file.filepath)
    throw err
  }
  if (no_ai && engineState().current === file.id) stopCurrent()

  res.json(getFileWithTags(db, file.id))
})

// DELETE /api/files/:id — permanently remove a missing file record
router.delete('/:id', requireAdmin, (req, res) => {
  const db = getDb()
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id)
  if (!file) return res.status(404).json({ error: 'Not found' })
  if (file.is_missing !== 1 || lstatSync(file.filepath, { throwIfNoEntry: false })) {
    throw new HttpError(409, 'Only missing files can be removed')
  }
  db.prepare('DELETE FROM files WHERE id = ?').run(file.id)
  if (file.group_id) dissolveIfSmall(db, file.group_id, actorFromReq(req), { countTrashed: true })
  audit(db, userActor(req.user), 'purge', { count: 1, record_only: true, files: [{ id: file.id, filename: file.filename }] })
  // Remove derived artifacts (thumbnail + cached frames); the media file itself is untouched.
  try { rmSync(file.thumbnail_path || path.join(config.thumbnailsDir, `${file.id}.jpg`), { force: true }) } catch {}
  try { rmSync(path.join(config.framesDir, String(file.id)), { recursive: true, force: true }) } catch {}
  res.json({ deleted: true })
})

// GET /api/files/:id/download — download the file as an attachment
router.get('/:id/download', (req, res) => {
  const db = getDb()
  const file = db.prepare('SELECT filepath, filename FROM files WHERE id = ?').get(req.params.id)
  if (!file) return res.status(404).json({ error: 'Not found' })

  let stat
  try {
    stat = statSync(file.filepath)
  } catch {
    return res.status(404).json({ error: 'File not found on disk' })
  }

  const safeName = file.filename.replace(/["\\\r\n]/g, '_')
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`)
  res.setHeader('Content-Length', stat.size)
  res.setHeader('Content-Type', 'application/octet-stream')
  createReadStream(file.filepath).pipe(res)
})

// GET /api/files/:id/stream — stream the media file with Range support
router.get('/:id/stream', (req, res) => {
  const db = getDb()
  const file = db.prepare('SELECT filepath, file_type FROM files WHERE id = ?').get(req.params.id)
  if (!file) return res.status(404).json({ error: 'Not found' })

  if (!sendFile(req, res, file.filepath, { contentType: mimeFor(file.filepath) })) {
    return res.status(404).json({ error: 'File not found on disk' })
  }
})

export default router
