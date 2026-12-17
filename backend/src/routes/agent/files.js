import { Router } from 'express'
import path from 'path'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { runBatch, MAX_BATCH } from '../../services/agentUpdates.js'
import { clampInt } from '../../services/frames.js'
import { csvRow } from '../../services/export/exporter.js'
import { deleteFiles, renameFile, mergeFiles } from '../../services/agentOps.js'
import { getTranscript } from '../../services/transcribe.js'
import { statSync } from 'fs'
import { publicBaseWithHint } from '../../services/publicUrl.js'
import { signDownload, mimeFor, MIN_TTL, MAX_TTL, DEFAULT_TTL } from '../../services/downloadLinks.js'
import { wrap, parseId, requireFile, serializeFiles, fileById, filterFromParams } from './shared.js'

const router = Router()

const FILE_FIELDS = [
  'id', 'filename', 'path', 'file_type', 'duration', 'width', 'height', 'fps', 'aspect_ratio', 'file_size', 'date_added',
  'is_missing', 'is_favorite', 'notes', 'description', 'ai_description', 'uploader', 'uploader_account', 'upload_source', 'source_url',
  'source_post_id', 'flag', 'group_id', 'group_title', 'group_position', 'group_size', 'folder_id', 'folder_path',
  'tags', 'tags_by_category', 'review', 'lease', 'urls',
]
const COMPACT_FIELDS = ['id', 'filename', 'duration', 'file_size', 'uploader', 'source_url', 'source_post_id', 'folder_path', 'tags_by_category']
const CSV_FIELDS = [
  'id', 'filename', 'path', 'duration', 'width', 'height', 'file_size', 'date_added', 'uploader', 'upload_source', 'source_url',
  'source_post_id', 'description', 'notes', 'folder_path', 'review_status', 'tags_by_category',
]
const MAX_PAGE = 1000

function parseFields(v) {
  if (v === undefined || v === '') return null
  const list = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean)
  const bad = list.filter((f) => !FILE_FIELDS.includes(f) && f !== 'review_status')
  if (bad.length) throw new HttpError(400, `Unknown field(s): ${bad.join(', ')}. Available: ${FILE_FIELDS.join(', ')}, review_status`)
  return list
}
const truthy = (v) => v === true || ['1', 'true', 'yes'].includes(String(v).toLowerCase())

// A cell for compact lines and CSV: scalars as they are, tags as "Category: a, b; Category2: c".
function flat(file, field) {
  if (field === 'review_status') return file.review.status
  const v = file[field]
  if (field === 'tags_by_category') return Object.entries(v).map(([c, names]) => `${c}: ${names.join(', ')}`).join('; ')
  if (field === 'tags') return v.map((t) => `${t.category}/${t.name}`).join('; ')
  if (v && typeof v === 'object') return JSON.stringify(v)
  return v ?? ''
}

// WHERE clause for the file filters shared by GET /files and bulk-update (query string or JSON object).
const FILTER_KEYS = ['status', 'folder', 'subfolders', 'tags', 'search', 'favorites', 'uploader', 'has_source', 'source_post_id', 'duration_min', 'duration_max']

router.get('/files', (req, res) => {
  const db = getDb()
  const { cursor } = req.query
  const exportFmt = req.query.export
  if (exportFmt !== undefined && exportFmt !== 'csv') throw new HttpError(400, 'export must be "csv"')
  const compact = truthy(req.query.compact)
  const fields = parseFields(req.query.fields)
  const limit = clampInt(req.query.page_size ?? req.query.limit, exportFmt ? MAX_PAGE : 50, 1, MAX_PAGE)

  const { where, params } = filterFromParams(db, req.query)
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM files f WHERE ${where}`).get(...params)
  const after = cursor ? clampInt(cursor, 0, 0, Number.MAX_SAFE_INTEGER) : 0
  const rows = db.prepare(
    `SELECT f.* FROM files f WHERE ${where} AND f.id > ? ORDER BY f.id LIMIT ?`
  ).all(...params, after, limit + 1)
  const page = rows.slice(0, limit)
  const next_cursor = rows.length > limit ? page.at(-1).id : null
  const files = serializeFiles(db, page)
  const pick = (cols) => files.map((f) => Object.fromEntries(cols.map((c) => [c, c === 'review_status' ? f.review.status : f[c]])))

  if (exportFmt === 'csv') {
    const cols = fields || CSV_FIELDS
    res.set({ 'X-Total-Count': String(total), 'X-Next-Cursor': next_cursor == null ? '' : String(next_cursor), 'Content-Disposition': 'attachment; filename="motionbase-files.csv"' })
    return res.type('text/csv').send(csvRow(cols) + files.map((f) => csvRow(cols.map((c) => flat(f, c)))).join(''))
  }
  if (compact) {
    const cols = fields || COMPACT_FIELDS
    return res.json({
      format: 'compact', columns: cols, separator: ' | ',
      lines: files.map((f) => cols.map((c) => { const v = flat(f, c); return String(v).replace(/\s*\n\s*/g, ' ').replace(/ \| /g, ' / ') }).join(' | ')),
      total, next_cursor,
    })
  }
  res.json({ files: fields ? pick([...new Set(['id', ...fields])]) : files, total, next_cursor })
})

// Batch + review routes are declared before /files/:id.
router.post('/files/bulk', (req, res) => {
  const { status, body } = runBatch(getDb(), req.body || {}, { agent: req.agent, action: 'files.bulk' })
  res.status(status).json(body)
})

const CHANGE_FIELDS = [
  'add_tag_ids', 'remove_tag_ids', 'set_tag_ids', 'add_tags', 'remove_tags', 'set_category_tags',
  'notes', 'notes_mode', 'folder_id', 'folder_path', 'favorite', 'mark_reviewed',
  'uploader', 'upload_source', 'source_url', 'description', 'source_post_id', 'flag',
]

// Apply one identical change to many files: { file_ids, ...change fields, create_missing, dry_run }
router.post('/files/apply', (req, res) => {
  const { file_ids, create_missing, dry_run, ...rest } = req.body || {}
  if (!Array.isArray(file_ids) || file_ids.length === 0) throw new HttpError(400, 'file_ids must be a non-empty array')
  if (file_ids.length > MAX_BATCH) throw new HttpError(413, `At most ${MAX_BATCH} files per request`)
  const unknown = Object.keys(rest).filter((k) => !CHANGE_FIELDS.includes(k))
  if (unknown.length) throw new HttpError(400, `Unknown field(s): ${unknown.join(', ')}`)
  const updates = file_ids.map((file_id) => ({ file_id, ...rest }))
  const { status, body } = runBatch(getDb(), { updates, create_missing, dry_run }, { agent: req.agent, action: 'files.apply' })
  res.status(status).json(body)
})

// Mark files reviewed: { file_ids, dry_run }
router.post('/files/review', (req, res) => {
  const { file_ids, dry_run } = req.body || {}
  if (!Array.isArray(file_ids) || file_ids.length === 0) throw new HttpError(400, 'file_ids must be a non-empty array')
  const updates = file_ids.map((file_id) => ({ file_id, mark_reviewed: true }))
  const { status, body } = runBatch(getDb(), { updates, dry_run }, { agent: req.agent, action: 'files.review' })
  res.status(status).json(body)
})

// Short-lived signed link to the original file (GET /dl/..., no auth header needed, Range supported).
router.post('/files/:id/download-url', (req, res) => {
  const db = getDb()
  const id = parseId(req.params.id)
  const file = db.prepare('SELECT id, filename, filepath, is_missing, file_size, file_mtime_ms FROM files WHERE id = ? AND deleted_at IS NULL').get(id)
  if (!file) throw new HttpError(404, 'File not found')
  if (file.is_missing) throw new HttpError(404, 'File is flagged as missing from disk')
  let stat
  try { stat = statSync(file.filepath) } catch { throw new HttpError(404, 'File is missing on disk') }
  const ttl = req.body?.ttl_seconds
  if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < MIN_TTL || ttl > MAX_TTL)) {
    throw new HttpError(400, `ttl_seconds must be an integer between ${MIN_TTL} and ${MAX_TTL}`)
  }
  const { size } = stat
  const mtime = Math.floor(stat.mtimeMs)
  if ((file.file_size != null && file.file_size !== size) || (file.file_mtime_ms != null && file.file_mtime_ms !== mtime)) {
    throw new HttpError(409, 'Media changed on disk. Rescan before requesting a download link.')
  }
  if (file.file_size == null || file.file_mtime_ms == null) {
    db.prepare('UPDATE files SET file_size = ?, file_mtime_ms = ? WHERE id = ?').run(size, mtime, id)
  }
  const { exp, sig, expires_at } = signDownload(db, id, ttl ?? DEFAULT_TTL)
  const base = publicBaseWithHint(req)
  const url = `${base}/dl/${id}/${encodeURIComponent(file.filename)}?exp=${exp}&sig=${sig}`
  res.json({
    file_id: id, filename: file.filename, url, expires_at, expires_in_seconds: exp - Math.floor(Date.now() / 1000),
    size_bytes: size, mime_type: mimeFor(file.filepath), range_requests: true,
    note: 'Anyone with this URL can download this one file until it expires. It must be reachable from where you fetch it.',
  })
})

router.get('/files/:id', (req, res) => {
  res.json(fileById(getDb(), parseId(req.params.id)))
})

router.patch('/files/:id', (req, res) => {
  const db = getDb()
  const id = parseId(req.params.id)
  requireFile(db, id)
  const { create_missing, dry_run, ...rest } = req.body || {}
  const { status, body } = runBatch(
    db, { updates: [{ file_id: id, ...rest }], create_missing, dry_run }, { agent: req.agent, action: 'files.update' }
  )
  if (status !== 200) return res.status(status).json(body)
  res.json({ ...body, file: fileById(db, id) })
})

router.post('/files/delete', (req, res) => res.json(deleteFiles(getDb(), req.agent, req.body || {})))
router.post('/files/merge', (req, res) => res.json(mergeFiles(getDb(), req.agent, req.body || {})))
router.post('/files/:id/rename', (req, res) => {
  const db = getDb()
  const id = parseId(req.params.id)
  requireFile(db, id)
  const out = renameFile(db, req.agent, { file_id: id, filename: req.body?.filename, dry_run: req.body?.dry_run ?? false })
  res.json(out.applied ? { ...out, file: fileById(db, id) } : out)
})

// Apply the same changes to every file matching a filter: { filter, changes, create_missing?, dry_run?, confirm? }.
// Always preview first: dry_run returns the count and a sample. More than BULK_CONFIRM_OVER matches need confirm: true.
const BULK_MAX = 2000
const BULK_CONFIRM_OVER = 25
router.post('/files/bulk-update', (req, res) => {
  const db = getDb()
  const { filter, changes, create_missing = false, dry_run = false, confirm = false } = req.body || {}
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new HttpError(400, `filter must be an object with at least one of: ${FILTER_KEYS.join(', ')}`)
  if (filter.tags === '') throw new HttpError(400, 'Empty tag filter')
  const badF = Object.keys(filter).filter((k) => !FILTER_KEYS.includes(k))
  if (badF.length || !Object.keys(filter).length) throw new HttpError(400, `Unknown or missing filter field(s) ${badF.join(', ')}. Available: ${FILTER_KEYS.join(', ')}`)
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw new HttpError(400, 'changes must be a non-empty object')
  const badC = Object.keys(changes).filter((k) => !CHANGE_FIELDS.includes(k))
  if (badC.length) throw new HttpError(400, `Unknown change field(s): ${badC.join(', ')}`)
  if (typeof dry_run !== 'boolean' || typeof confirm !== 'boolean') throw new HttpError(400, 'dry_run and confirm must be booleans')

  const { where, params } = filterFromParams(db, filter)
  const ids = db.prepare(`SELECT f.id FROM files f WHERE ${where} ORDER BY f.id LIMIT ?`).all(...params, BULK_MAX + 1).map((r) => r.id)
  if (ids.length > BULK_MAX) throw new HttpError(413, `The filter matches more than ${BULK_MAX} files; narrow it (folder, tags, duration...) or run it in slices`)
  if (!ids.length) return res.json({ matched: 0, applied: false, dry_run, needs_confirm: false, message: 'No files match the filter' })
  const needsConfirm = !dry_run && !confirm && ids.length > BULK_CONFIRM_OVER
  const preview = dry_run || needsConfirm
  const updates = ids.map((file_id) => ({ file_id, ...changes }))
  const { status, body } = runBatch(db, { updates, create_missing, dry_run: preview }, { agent: req.agent, action: 'files.bulk_update', maxBatch: BULK_MAX })
  if (status !== 200) return res.status(status).json({ ...body, matched: ids.length })
  const { results, ...rest } = body
  res.json({
    matched: ids.length, sample_file_ids: ids.slice(0, 20), needs_confirm: needsConfirm,
    ...(needsConfirm ? { message: `This changes ${ids.length} files (more than ${BULK_CONFIRM_OVER}). Review the preview, then repeat with confirm: true.` } : {}),
    ...rest, applied: preview ? 0 : rest.applied,
    preview: { changed: results.filter((r) => r.changed).length, sample: results.filter((r) => r.changed).slice(0, 10) },
  })
})

router.get('/files/:id/transcript', wrap(async (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const num2 = (v) => (v === undefined || v === '' ? undefined : Number(v))
  res.json({ file_id: file.id, ...(await getTranscript(db, file, { refresh: truthy(req.query.refresh), start: num2(req.query.start), end: num2(req.query.end) })) })
}))

export default router
