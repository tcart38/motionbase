import { agentCatalog } from './catalog.js'
import { Router } from 'express'
import { existsSync, readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { agentAuth } from '../middleware/agentAuth.js'
import { HttpError } from '../services/errors.js'
import { buildFileFilter, uploadersFor, groupInfoFor } from '../services/fileQuery.js'
import { getTree, getPathMap, findByPath, ensurePath, getFolder } from '../services/folders.js'
import { runBatch, requiresConfirmation, MAX_BATCH } from '../services/agentUpdates.js'
import { listActivity, getActivity, logActivity } from '../services/activity.js'
import {
  ffmpegAvailable, clampInt, getFrame, getContactSheet, getFrameTimes, effectiveCount, resolveRange,
  MAX_FRAMES, MAX_WIDTH,
} from '../services/frames.js'
import { actorFromAgent } from '../services/history.js'
import { buildOpenApi } from '../agent/openapi.js'
import { requireMoments, listMoments } from '../services/moments.js'
import { searchMoments } from '../services/momentSearch.js'
import { submitProposals, listProposals } from '../services/proposals.js'
import { startUrlImport, startFolderImport, retryJob, getJob, listJobs, downloadAndProbe, allowedRoots, parseImportList } from '../services/importJobs.js'
import { findMatches, findDuplicateGroups, ensureFingerprints, fingerprintFile, DEFAULT_MIN_SIMILARITY } from '../services/fingerprint.js'
import { csvRow } from '../services/exporter.js'
import { healthCheck, exportMetadata } from '../services/housekeeping.js'
import { deleteFiles, renameFile, mergeFiles, editTaxonomy, editFolder, getStyleGuide, setStyleGuide, runOp } from '../services/agentOps.js'
import { revertActivity } from '../services/activity.js'
import { getTranscript } from '../services/transcribe.js'
import { promises as fsp, statSync } from 'fs'
import { publicBaseWithHint } from '../services/publicUrl.js'
import { signDownload, mimeFor, MIN_TTL, MAX_TTL, DEFAULT_TTL } from '../services/downloadLinks.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(readFileSync(path.join(__dirname, '../../package.json'), 'utf8'))

const router = Router()
// Express 4 does not catch rejected promises from async handlers.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
export const BASE = '/api/agent/v1'
const STATUSES = ['pending', 'untagged', 'needs_review', 'agent_reviewed', 'reviewed', 'flagged', 'all']

// ---- public discovery -------------------------------------------------------

router.get('/', (req, res) => {
  res.json({
    name: 'MotionBase Agent API',
    version,
    base_url: BASE,
    auth: 'Authorization: Bearer mb_... (create a token in Settings > Agent API)',
    openapi: `${BASE}/openapi.json`,
    docs: 'docs/AGENT_API.md in the repository',
    endpoints: [
      'GET /catalog', 'POST /catalog/next', 'POST /catalog/renew', 'POST /catalog/submit', 'POST /catalog/sequence',
      'GET /status', 'GET /taxonomy', 'GET /files/{id}/moments', 'GET /moments/search', 'POST|GET /files/{id}/analysis-proposals',
      'GET /files', 'GET /files/{id}', 'PATCH /files/{id}',
      'GET /duplicates', 'POST /match',
      'POST /files/delete', 'POST /files/merge', 'POST /files/{id}/rename', 'POST /files/bulk-update', 'GET /files/{id}/transcript',
      'POST /taxonomy/edit', 'POST /folders/edit', 'GET|PUT /style-guide', 'POST /queue/next-batch',
      'POST /activity/{id}/undo', 'GET /health', 'POST /export', 'POST /import/list',
      'POST /files/{id}/download-url',
      'GET /files/{id}/frames', 'GET /files/{id}/frames/{i}.jpg',
      'GET /files/{id}/contact-sheet.jpg', 'GET /files/{id}/thumbnail.jpg',
      'POST /files/bulk', 'POST /files/apply', 'POST /files/review',
      'POST /queue/claim', 'POST /queue/release',
      'POST /import/urls', 'POST /import/folder', 'GET /import/jobs', 'GET /import/jobs/{id}',
      'POST /categories', 'POST /tags', 'POST /folders', 'GET /activity',
    ],
  })
})

router.get('/openapi.json', (req, res) => res.json(buildOpenApi(version)))

router.use(agentAuth)
router.use('/catalog', agentCatalog)
router.use((req,res,next) => {
  if (!req.agent.catalogOnly || (req.method === 'GET' && ['/taxonomy','/status','/style-guide'].includes(req.path))) return next()
  res.status(403).json({error:'Catalog-only token. Use motionbase_catalog_next and motionbase_catalog_submit.'})
})

// ---- helpers ----------------------------------------------------------------

function parseId(v) {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'Invalid id')
  return n
}

function requireFile(db, id) {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
  if (!f || f.deleted_at) throw new HttpError(404, 'File not found')
  return f
}

function relPath(filepath) {
  const rel = path.relative(config.mediaDir, filepath)
  return rel.startsWith('..') ? path.basename(filepath) : rel.split(path.sep).join('/')
}

function reviewStatus(f) {
  if (f.reviewed_at) return 'reviewed'
  if (f.agent_reviewed_at) return 'needs_review'
  return 'pending'
}

function serializeFiles(db, rows) {
  if (rows.length === 0) return []
  const pathMap = getPathMap(db)
  const ids = rows.map((r) => r.id)
  const tagRows = db.prepare(`
    SELECT ft.file_id, ft.source, ft.confidence, t.id, t.name, c.id AS category_id, c.name AS category
    FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id
    WHERE ft.file_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.name, t.name
  `).all(...ids)
  const descriptions = new Map(db.prepare(`SELECT d.file_id,d.ai_description FROM current_descriptions d
    JOIN files f ON f.id=d.file_id AND f.media_rev=d.revision
    WHERE d.file_id IN (${ids.map(() => '?').join(',')}) ORDER BY d.run_id`).all(...ids).map(row=>[row.file_id,row.ai_description]))
  const byFile = {}
  for (const t of tagRows) {
    ;(byFile[t.file_id] = byFile[t.file_id] || []).push(
      { id: t.id, name: t.name, category_id: t.category_id, category: t.category, source: t.source, confidence:t.confidence }
    )
  }
  const uploaders = uploadersFor(db, rows)
  const groups = groupInfoFor(db, rows)
  const now = new Date().toISOString()
  return rows.map((f) => {
    const tags = byFile[f.id] || []
    const prefix = `${BASE}/files/${f.id}`
    return {
      id: f.id,
      filename: f.filename,
      path: relPath(f.filepath),
      file_type: f.file_type,
      duration: f.duration, width: f.width, height: f.height, fps: f.fps,
      aspect_ratio: f.aspect_ratio, file_size: f.file_size, date_added: f.date_added,
      is_missing: !!f.is_missing,
      is_favorite: !!f.is_favorite,
      notes: f.notes,
      description: f.description ?? null, ai_description: descriptions.get(f.id) ?? null,
      // the original author when one was set (e.g. the LinkedIn poster), otherwise the account that added the file
      uploader: f.uploader_name ?? (f.uploaded_by ? uploaders.get(f.uploaded_by)?.display_name ?? null : null),
      uploader_account: f.uploaded_by ? uploaders.get(f.uploaded_by)?.display_name ?? null : null,
      upload_source: f.upload_source ?? null,
      source_url: f.source_url ?? null,
      source_post_id: f.source_post_id ?? null,
      flag: f.flagged_at ? { reason: f.flag_reason, confidence: f.flag_confidence, at: f.flagged_at } : null,
      group_id: f.group_id ?? null,
      group_title: f.group_id ? groups.get(f.group_id)?.title ?? null : null,
      group_position: f.group_id ? f.group_position ?? null : null,
      group_size: f.group_id ? groups.get(f.group_id)?.size ?? 0 : null,
      folder_id: f.folder_id,
      folder_path: f.folder_id ? pathMap.get(f.folder_id) ?? null : null,
      tags,
      tags_by_category: tags.reduce((acc, t) => ((acc[t.category] = acc[t.category] || []).push(t.name), acc), {}),
      review: {
        status: reviewStatus(f),
        needs_tagging: !!f.needs_tagging,
        reviewed_at: f.reviewed_at, reviewed_by: f.reviewed_by,
        agent_reviewed_at: f.agent_reviewed_at,
      },
      lease: f.lease_owner && f.lease_until > now ? { owner: f.lease_owner, until: f.lease_until } : null,
      urls: {
        thumbnail: `${prefix}/thumbnail.jpg`,
        frames: `${prefix}/frames`,
        contact_sheet: `${prefix}/contact-sheet.jpg`,
      },
    }
  })
}

const fileById = (db, id) => serializeFiles(db, [requireFile(db, id)])[0]

// ---- status / taxonomy -------------------------------------------------------

router.get('/status', wrap(async (req, res) => {
  const db = getDb()
  const count = (status) => {
    const { where, params } = buildFileFilter(db, { status })
    return db.prepare(`SELECT COUNT(*) AS n FROM files f WHERE ${where}`).get(...params).n
  }
  const now = new Date().toISOString()
  const { leased } = db.prepare(
    'SELECT COUNT(*) AS leased FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND lease_until > ?'
  ).get(now)
  res.json({
    version,
    server_time: now,
    agent: req.agent.name,
    requires_confirmation: requiresConfirmation(db),
    ffmpeg: await ffmpegAvailable(),
    counts: Object.fromEntries(STATUSES.map((s) => [s, count(s)])),
    leased,
  })
}))

export function buildTaxonomy(db) {
  const cats = db.prepare('SELECT * FROM tag_categories ORDER BY position IS NULL, position, name COLLATE NOCASE').all()
  const tags = db.prepare(`
    SELECT t.id, t.category_id, t.name, t.description, COUNT(ft.file_id) AS file_count
    FROM tags t LEFT JOIN file_tags ft ON ft.tag_id = t.id GROUP BY t.id ORDER BY t.position IS NULL, t.position, t.name COLLATE NOCASE
  `).all()
  const pathMap = getPathMap(db)
  const { folders, unfiled_count } = getTree(db)
  return {
    categories: cats.map((c) => ({
      id: c.id, name: c.name, description: c.description, selection: c.selection,
      aliases: db.prepare('SELECT a.alias,t.name FROM catalog_aliases a JOIN tags t ON a.tag_id=t.id AND t.category_id=a.category_id WHERE a.category_id=?').all(c.id),
      catalog_policy: c.catalog_policy, is_system: !!c.is_system, // system categories are read-only for agents
      tags: tags.filter((t) => t.category_id === c.id).map(({ category_id, ...t }) => t),
    })),
    folders: folders.map((f) => ({
      id: f.id, parent_id: f.parent_id, name: f.name, path: pathMap.get(f.id),
      file_count: f.file_count, total_count: f.total_count,
    })),
    unfiled_count,
  }
}

router.get('/taxonomy', (req, res) => {
  const db = getDb()
  res.json({ ...buildTaxonomy(db), style_guide: getStyleGuide(db) })
})

// ---- files -------------------------------------------------------------------

function resolveFolderParam(db, folder) {
  if (folder === undefined || folder === '' || folder === 'none') return folder || ''
  if (/^\d+$/.test(folder)) return folder
  const f = findByPath(db, folder)
  if (!f) throw new HttpError(404, `Folder "${folder}" not found`)
  return String(f.id)
}

export const FILE_FIELDS = [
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
const num = (name, v) => {
  if (v === undefined || v === '') return ''
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${name} must be a non-negative number`)
  return n
}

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
export const FILTER_KEYS = ['status', 'folder', 'subfolders', 'tags', 'search', 'favorites', 'uploader', 'has_source', 'source_post_id', 'duration_min', 'duration_max']
function filterFromParams(db, p) {
  const { status = 'all', folder, subfolders = '1', tags = '', search = '', favorites = '', uploader = '' } = p
  if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`)
  return buildFileFilter(db, {
    status: status === 'all' ? '' : status,
    folder: resolveFolderParam(db, folder === undefined ? undefined : String(folder)), subfolders: String(subfolders), tags: String(tags), search: String(search),
    favorites: String(favorites), uploader: String(uploader),
    hasSource: p.has_source ?? '', sourcePostId: p.source_post_id ?? '',
    durationMin: num('duration_min', p.duration_min), durationMax: num('duration_max', p.duration_max),
  })
}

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

// Groups of library videos that are the same content (perceptual fingerprint + duration). Fingerprints are computed
// on demand and cached, at most max_compute per call: repeat while complete is false.
router.get('/duplicates', wrap(async (req, res) => {
  const db = getDb()
  const minSimilarity = req.query.min_similarity === undefined ? DEFAULT_MIN_SIMILARITY : Number(req.query.min_similarity)
  if (!(minSimilarity >= 0.5 && minSimilarity <= 1)) throw new HttpError(400, 'min_similarity must be between 0.5 and 1')
  let folderIds = null
  const folder = resolveFolderParam(db, req.query.folder)
  if (folder === 'none') folderIds = []
  else if (folder) {
    folderIds = db.prepare(`WITH RECURSIVE d(id) AS (SELECT id FROM folders WHERE id = ? UNION ALL SELECT x.id FROM folders x JOIN d ON x.parent_id = d.id) SELECT id FROM d`)
      .all(Number(folder)).map((r) => r.id)
  }
  const out = await findDuplicateGroups(db, { folderIds, minSimilarity, budget: clampInt(req.query.max_compute, 50, 0, 500) })
  res.json({ min_similarity: minSimilarity, ...out })
}))

// Nearest library videos to a URL, a server file, or a library file: { url | path | file_id, limit?, min_similarity?, max_compute?, duration_window? }
router.post('/match', wrap(async (req, res) => {
  const db = getDb()
  const { url, path: p, file_id } = req.body || {}
  const given = [url, p, file_id].filter((v) => v !== undefined)
  if (given.length !== 1) throw new HttpError(400, 'Give exactly one of url, path or file_id')
  const limit = clampInt(req.body.limit, 5, 1, 50)
  const budget = clampInt(req.body.max_compute, 50, 0, 500)
  const minSimilarity = req.body.min_similarity === undefined ? 0 : Number(req.body.min_similarity)
  const rel = req.body.duration_window === undefined ? 0.25 : Number(req.body.duration_window)
  if (!(minSimilarity >= 0 && minSimilarity <= 1)) throw new HttpError(400, 'min_similarity must be between 0 and 1')
  if (!(rel >= 0 && rel <= 1)) throw new HttpError(400, 'duration_window must be between 0 and 1 (fraction of the duration)')
  const window = { rel, floor: 2 }

  let probe, excludeId = null, remove = async () => {}, source
  if (file_id !== undefined) {
    const file = requireFile(db, parseId(file_id))
    if (file.file_type !== 'video') throw new HttpError(400, 'Only videos can be matched')
    await ensureFingerprints(db, [file], { budget: 1 })
    const fresh = db.prepare('SELECT fingerprint FROM files WHERE id = ?').get(file.id)
    if (!fresh.fingerprint || fresh.fingerprint.length % 16) throw new HttpError(422, 'Could not read frames from this file')
    probe = { fingerprint: fresh.fingerprint, duration: file.duration, size: file.file_size }
    excludeId = file.id; source = { file_id: file.id, filename: file.filename }
  } else if (url !== undefined) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) throw new HttpError(400, 'url must be an http(s) URL')
    const dl = await downloadAndProbe(url.trim())
    probe = dl; remove = dl.remove; source = { url: url.trim() }
  } else {
    if (typeof p !== 'string' || !p.trim()) throw new HttpError(400, 'path must be a file path on the MotionBase server')
    const real = await fsp.realpath(path.resolve(p)).catch(() => null)
    if (!real || !(await fsp.stat(real)).isFile()) throw new HttpError(404, `Not a file on the MotionBase server: ${p}`)
    const roots = await allowedRoots()
    if (!roots.some((r) => { const rel2 = path.relative(r, real); return rel2 === '' || (!rel2.startsWith('..') && !path.isAbsolute(rel2)) })) {
      throw new HttpError(403, `File is outside the allowed import locations (${[config.mediaDir, ...config.importDirs].join(', ')})`)
    }
    probe = await fingerprintFile(real, { fileType: 'video' }); source = { path: real }
  }
  let r
  try { r = await findMatches(db, probe, { minSimilarity, limit, budget, excludeId, window }) } finally { await remove() }
  res.json({
    source: { ...source, duration: probe.duration, file_size: probe.size },
    matches: r.matches, complete: r.complete, unfingerprinted: r.unfingerprinted,
    likely_duplicate: r.matches[0]?.similarity >= DEFAULT_MIN_SIMILARITY ? r.matches[0].file_id : null,
  })
}))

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
  const file = db.prepare('SELECT id, filename, filepath, is_missing FROM files WHERE id = ? AND deleted_at IS NULL').get(id)
  if (!file) throw new HttpError(404, 'File not found')
  if (file.is_missing) throw new HttpError(404, 'File is flagged as missing from disk')
  let size
  try { size = statSync(file.filepath).size } catch { throw new HttpError(404, 'File is missing on disk') }
  const ttl = req.body?.ttl_seconds
  if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < MIN_TTL || ttl > MAX_TTL)) {
    throw new HttpError(400, `ttl_seconds must be an integer between ${MIN_TTL} and ${MAX_TTL}`)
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

// ---- moments (read-only for agents; answer 404 moments_disabled while the setting is off) --------------------------
router.get('/files/:id/moments', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const id = parseId(req.params.id)
  requireFile(db, id)
  const moments = listMoments(db, id).filter((m) => m.review_state === 'accepted')
  const rev = db.prepare('SELECT media_rev FROM files WHERE id = ?').get(id)?.media_rev
  res.json({ file_id: id, media_rev: rev, moments: moments.map((m) => ({
    id: m.id, start_ms: m.start_ms, end_ms: m.end_ms, title: m.title, description: m.description, sound_cue: m.sound_cue,
    review_state: m.review_state, revision: m.revision, stale: m.stale, tags: m.tags.map((t) => `${t.category}/${t.name}`),
  })) })
})

// Agents PROPOSE moments, tags, a description and measurements; a person reviews them in the Inbox. Drafts only:
// nothing is searchable until accepted and the file is never marked reviewed. dry_run:true validates and previews.
router.post('/files/:id/analysis-proposals', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const id = parseId(req.params.id)
  requireFile(db, id)
  const body = req.body || {}
  if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') throw new HttpError(400, 'dry_run must be a boolean')
  const out = submitProposals(db, id, body, actorFromAgent(req.agent), { dryRun: body.dry_run === true })
  res.status(out.applied && !out.replayed ? 201 : 200).json(out)
})
// What was proposed for this file and what people decided (rejected ones are not resubmitted). state: open (default) | pending | all
router.get('/files/:id/analysis-proposals', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const id = parseId(req.params.id)
  requireFile(db, id)
  res.json(listProposals(db, id, { state: ['pending', 'all'].includes(req.query.state) ? req.query.state : 'open' }))
})

// q + moment_tags must match the same moment; every other filter is the usual file filter (whole-clip tags etc.).
router.get('/moments/search', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const filter = filterFromParams(db, req.query)
  res.json(searchMoments(db, { filter, q: req.query.q, momentTags: req.query.moment_tags, limit: req.query.limit, cursor: req.query.cursor }))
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

// ---- frames ------------------------------------------------------------------

function frameParams(req, file) {
  return {
    count: clampInt(req.query.count, 8, 1, MAX_FRAMES),
    width: clampInt(req.query.width, 640, 64, MAX_WIDTH),
  }
}

router.get('/files/:id/frames', (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const { count, width } = frameParams(req, file)
  const n = effectiveCount(file, count)
  const times = getFrameTimes(file, n)
  const prefix = `${BASE}/files/${file.id}`
  res.json({
    file_id: file.id, file_type: file.file_type, duration: file.duration, count: n, width,
    frames: times.map((t, i) => ({ index: i, time_seconds: t, url: `${prefix}/frames/${i}.jpg?count=${n}&width=${width}` })),
    contact_sheet_url: `${prefix}/contact-sheet.jpg?count=${n}&cols=${Math.min(3, n)}`,
  })
})

function sendJpeg(res, file, headers = {}) {
  res.set({ 'Cache-Control': 'private, max-age=300', ...headers })
  res.type('image/jpeg').sendFile(file)
}

router.get('/files/:id/frames/:index.jpg', wrap(async (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const { count, width } = frameParams(req, file)
  const index = Number(req.params.index)
  if (!Number.isInteger(index) || index < 0) throw new HttpError(400, 'Invalid frame index')
  sendJpeg(res, await getFrame(file, { index, count, width }))
}))

router.get('/files/:id/contact-sheet.jpg', wrap(async (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const count = clampInt(req.query.count, 9, 1, MAX_FRAMES)
  const cols = clampInt(req.query.cols, 3, 1, MAX_FRAMES)
  const range = resolveRange(file, req.query.start, req.query.end)
  const { path: p, times, layout } = await getContactSheet(file, { count, cols, range })
  sendJpeg(res, p, {
    'X-Frame-Times': times.join(','),
    'X-Sheet-Layout': `${layout.cols}x${layout.rows}`,
  })
}))

router.get('/files/:id/thumbnail.jpg', (req, res) => {
  const file = requireFile(getDb(), parseId(req.params.id))
  if (!file.thumbnail_path || !existsSync(file.thumbnail_path)) throw new HttpError(404, 'No thumbnail')
  sendJpeg(res, file.thumbnail_path)
})

// ---- taxonomy creation (idempotent) -----------------------------------------

function logCreate(db, req, kind, detail) {
  logActivity(db, { agent: req.agent, action: `taxonomy.create_${kind}`, after: detail })
}

router.post('/categories', (req, res) => {
  const db = getDb()
  const { name, description = null, selection = 'multi' } = req.body || {}
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n) throw new HttpError(400, 'name is required')
  if (!['single', 'multi'].includes(selection)) throw new HttpError(400, "selection must be 'single' or 'multi'")
  let cat = db.prepare('SELECT * FROM tag_categories WHERE name = ? COLLATE NOCASE').get(n)
  if (cat) return res.json({ created: false, category: cat })
  const id = db.prepare('INSERT INTO tag_categories (name, is_system, description, selection) VALUES (?, 0, ?, ?)')
    .run(n, description?.trim?.() || null, selection).lastInsertRowid
  cat = db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(id)
  logCreate(db, req, 'category', { category: cat.name })
  res.status(201).json({ created: true, category: cat })
})

router.post('/tags', (req, res) => {
  const db = getDb()
  const { category_id, category, name, description = null, create_missing = false } = req.body || {}
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n) throw new HttpError(400, 'name is required')
  if (category_id === undefined && !category) throw new HttpError(400, 'category_id or category is required')

  let cat = category_id !== undefined
    ? db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(category_id)
    : db.prepare('SELECT * FROM tag_categories WHERE name = ? COLLATE NOCASE').get(String(category))
  if (!cat && category && create_missing) {
    const id = db.prepare('INSERT INTO tag_categories (name, is_system) VALUES (?, 0)').run(String(category).trim()).lastInsertRowid
    cat = db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(id)
    logCreate(db, req, 'category', { category: cat.name })
  }
  if (!cat) throw new HttpError(404, 'Category not found (pass create_missing: true with a category name to create it)')
  if (cat.is_system) throw new HttpError(403, 'System categories cannot be changed by agents')

  let tag = db.prepare('SELECT * FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(cat.id, n)
  if (tag) return res.json({ created: false, tag: { ...tag, category: cat.name } })
  const id = db.prepare('INSERT INTO tags (category_id, name, description) VALUES (?, ?, ?)')
    .run(cat.id, n, description?.trim?.() || null).lastInsertRowid
  tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(id)
  logCreate(db, req, 'tag', { tag: `${cat.name}/${tag.name}` })
  res.status(201).json({ created: true, tag: { ...tag, category: cat.name } })
})

router.post('/folders', (req, res) => {
  const db = getDb()
  const { path: p, name, parent_id, parent_path } = req.body || {}
  let full = p
  if (full === undefined) {
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'path (or name) is required')
    let parent = ''
    if (parent_id !== undefined && parent_id !== null) {
      const pf = getFolder(db, parent_id)
      if (!pf) throw new HttpError(404, 'Parent folder not found')
      parent = getPathMap(db).get(pf.id)
    } else if (parent_path) parent = String(parent_path)
    full = parent ? `${parent}/${name}` : name
  }
  const { folder, created } = db.transaction(() => ensurePath(db, full))()
  const out = { created: created > 0, folder: { ...folder, path: getPathMap(db).get(folder.id) } }
  if (created) logCreate(db, req, 'folder', { folder: out.folder.path })
  res.status(created ? 201 : 200).json(out)
})

// ---- queue / leases ----------------------------------------------------------

// Claim a batch of files for processing. Leases are advisory and expire on their own.
function claimFiles(db, agent, body) {
  const { status = 'pending', owner } = body || {}
  if (!STATUSES.includes(status) || status === 'all') throw new HttpError(400, `status must be one of ${STATUSES.filter((s) => s !== 'all').join(', ')}`)
  const limit = clampInt(body?.limit, 10, 1, 100)
  const leaseSeconds = clampInt(body?.lease_seconds, 900, 30, 3600)
  const who = typeof owner === 'string' && owner.trim() ? owner.trim().slice(0, 80) : agent.name

  const now = new Date()
  const until = new Date(now.getTime() + leaseSeconds * 1000).toISOString()
  const { where, params } = buildFileFilter(db, { status })
  const rows = db.transaction(() => {
    const picked = db.prepare(`
      SELECT f.* FROM files f
      WHERE ${where} AND f.file_type='video' AND f.flagged_at IS NULL AND (f.lease_until IS NULL OR f.lease_until <= ?)
      ORDER BY f.id LIMIT ?
    `).all(...params, now.toISOString(), limit)
    const upd = db.prepare('UPDATE files SET lease_owner = ?, lease_until = ? WHERE id = ?')
    for (const f of picked) { upd.run(who, until, f.id); f.lease_owner = who; f.lease_until = until }
    return picked
  })()
  return { owner: who, lease_until: rows.length ? until : null, lease_seconds: leaseSeconds, files: serializeFiles(db, rows) }
}

router.post('/queue/claim', (req, res) => {
  res.json(claimFiles(getDb(), req.agent, req.body))
})

// Claim + everything needed to categorize in ONE call: the files, the taxonomy, the style guide, a few already
// reviewed files as examples, and the rules of the workflow.
router.post('/queue/next-batch', (req, res) => {
  const db = getDb()
  const claim = claimFiles(db, req.agent, { limit: 8, ...req.body })
  const {where,params} = buildFileFilter(db,{status:req.body?.status || 'pending'})
  const queue = db.prepare(`SELECT COUNT(*) AS eligible, COUNT(CASE WHEN lease_until>? THEN 1 END) AS leased
    FROM files f WHERE ${where} AND f.file_type='video' AND f.flagged_at IS NULL`).get(new Date().toISOString(),...params)
  const nEx = clampInt(req.body?.examples, 3, 0, 10)
  const examples = nEx ? serializeFiles(db, db.prepare(`
    SELECT f.* FROM files f WHERE f.reviewed_at IS NOT NULL AND f.deleted_at IS NULL AND f.is_missing = 0
      AND EXISTS (SELECT 1 FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id WHERE ft.file_id = f.id AND c.is_system = 0)
    ORDER BY f.reviewed_at DESC LIMIT ?`).all(nEx)).map((f) => ({ id: f.id, filename: f.filename, notes: f.notes?.slice(0, 300) ?? null, tags_by_category: f.tags_by_category })) : []
  const count = (status) => { const { where, params } = buildFileFilter(db, { status }); return db.prepare(`SELECT COUNT(*) AS n FROM files f WHERE ${where}`).get(...params).n }
  res.json({
    ...claim,
    claimed: claim.files.length,
    queue: { ...queue, available: queue.eligible - queue.leased, finished: queue.eligible === 0 },
    remaining: { pending: count('pending'), flagged: count('flagged') },
    taxonomy: buildTaxonomy(db),
    style_guide: getStyleGuide(db),
    examples,
    workflow: [
      'Look at each file (motionbase_view_contact_sheet; motionbase_get_transcript when someone talks).',
      'Prefer existing tags; follow the style guide when creating new ones.',
      'motionbase_update_files with dry_run:true, then for real; mark_reviewed only when confident.',
      'When unsure, do NOT guess: set flag {reason, confidence} so a human reviews it.',
      'Release files you do not finish (motionbase_release_files), then call next_batch again.',
    ],
  })
})

// Release leases held by this owner: { file_ids? (default: all), owner? }
router.post('/queue/release', (req, res) => {
  const db = getDb()
  const { file_ids, owner } = req.body || {}
  const who = typeof owner === 'string' && owner.trim() ? owner.trim() : req.agent.name
  let released
  if (file_ids === undefined) {
    released = db.prepare('UPDATE files SET lease_owner = NULL, lease_until = NULL WHERE lease_owner = ?').run(who).changes
  } else {
    if (!Array.isArray(file_ids) || !file_ids.every(Number.isInteger)) throw new HttpError(400, 'file_ids must be an array of integers')
    const stmt = db.prepare('UPDATE files SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?')
    released = db.transaction(() => file_ids.reduce((n, id) => n + stmt.run(id, who).changes, 0))()
  }
  res.json({ released, owner: who })
})

// ---- activity ----------------------------------------------------------------

router.get('/activity', (req, res) => {
  const db = getDb()
  if (req.query.id) {
    const a = getActivity(db, parseId(req.query.id))
    if (!a) throw new HttpError(404, 'Not found')
    return res.json(a)
  }
  res.json(listActivity(db, req.query))
})

// ---- records, taxonomy and folder control (all previewable, destructive ones need confirm, all undoable) ---------------

router.post('/files/delete', (req, res) => res.json(deleteFiles(getDb(), req.agent, req.body || {})))
router.post('/files/merge', (req, res) => res.json(mergeFiles(getDb(), req.agent, req.body || {})))
router.post('/files/:id/rename', (req, res) => {
  const db = getDb()
  const id = parseId(req.params.id)
  requireFile(db, id)
  const out = renameFile(db, req.agent, { file_id: id, filename: req.body?.filename, dry_run: req.body?.dry_run ?? false })
  res.json(out.applied ? { ...out, file: fileById(db, id) } : out)
})
router.post('/taxonomy/edit', (req, res) => res.json(editTaxonomy(getDb(), req.agent, req.body || {})))
router.post('/folders/edit', (req, res) => res.json(editFolder(getDb(), req.agent, req.body || {})))

router.get('/style-guide', (req, res) => res.json({ style_guide: getStyleGuide(getDb()) }))
router.put('/style-guide', (req, res) => res.json(setStyleGuide(getDb(), req.agent, req.body || {})))

// Apply the same changes to every file matching a filter: { filter, changes, create_missing?, dry_run?, confirm? }.
// Always preview first: dry_run returns the count and a sample. More than BULK_CONFIRM_OVER matches need confirm: true.
const BULK_MAX = 2000
const BULK_CONFIRM_OVER = 25
router.post('/files/bulk-update', (req, res) => {
  const db = getDb()
  const { filter, changes, create_missing = false, dry_run = false, confirm = false } = req.body || {}
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new HttpError(400, `filter must be an object with at least one of: ${FILTER_KEYS.join(', ')}`)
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

// Undo one of this token's own changes (or any, for the env token). Same effect as Revert in the web UI.
router.post('/activity/:id/undo', (req, res) => {
  const db = getDb()
  const row = db.prepare('SELECT token_id FROM agent_activity WHERE id = ?').get(parseId(req.params.id))
  if (!row) throw new HttpError(404, 'Not found')
  if (req.agent.tokenId != null && row.token_id !== req.agent.tokenId) throw new HttpError(403, 'You can only undo changes made with your own token; ask the user to revert others in MotionBase')
  res.json(revertActivity(db, parseId(req.params.id), { by: actorFromAgent(req.agent) }))
})

router.get('/health', wrap(async (req, res) => res.json(await healthCheck(getDb()))))
router.post('/export', wrap(async (req, res) => res.json(await exportMetadata(getDb(), req.body || {}))))

// ---- import (background jobs) -------------------------------------------------------------------------------

router.post('/import/urls', (req, res) => {
  res.status(202).json(startUrlImport(req.body, req.agent))
})

// Pasted text or CSV: { text, format?: auto|lines|csv, ...same options as /import/urls }
router.post('/import/list', (req, res) => {
  const { text, format, ...opts } = req.body || {}
  const { items, warnings } = parseImportList(text, format)
  res.status(202).json({ ...startUrlImport({ ...opts, items }, req.agent), parsed: items.length, warnings })
})

router.post('/import/folder', wrap(async (req, res) => {
  res.status(202).json(await startFolderImport(req.body?.path, req.agent, { mode: req.body?.mode }))
}))

router.get('/import/jobs', (req, res) => res.json({ jobs: listJobs() }))

router.get('/import/jobs/:id', (req, res) => {
  const job = getJob(req.params.id, { onlyProblems: req.query.only_problems === '1' || req.query.only_problems === 'true' })
  if (!job) throw new HttpError(404, 'No such job (only the newest 200 jobs are kept)')
  res.json(job)
})

// Re-run the interrupted items of a job (after a server restart) with the job's original options.
router.post('/import/jobs/:id/retry', (req, res) => {
  res.status(202).json(retryJob(req.params.id, { includeFailed: req.body?.include_failed === true }))
})

export default router
