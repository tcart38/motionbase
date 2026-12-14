import { spawn } from 'child_process'
import { promises as fs, mkdirSync } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { HttpError } from './errors.js'
import { actorFromAgent } from './history.js'
import { applyImportMeta, enrichLinkedIn } from './importMeta.js'
import { runBatch } from './agentUpdates.js'
import { fingerprintFile, findMatches, DEFAULT_MIN_SIMILARITY } from './fingerprint.js'
import { isLinkedInUrl, fetchPage, extractLinkedInPost, downloadLinkedInItems } from './linkedinPost.js'
import { groupImportedFiles, postGroupTitle } from './groups.js'
import { claimUpload, listMediaFiles, runScanAndWait } from './scanner.js'
import { buildYtdlpArgs, buildInfoArgs, importMetaDir } from '../routes/import.js'

// Background import jobs for the agent API / MCP. Jobs and per-item status are persisted in SQLite
// (import_jobs / import_job_items) and the newest 50 are cached in memory. A job that was queued or running
// when the server stopped is marked "interrupted" on the next load (its unfinished items too) and is NOT
// restarted automatically: retryJob() re-runs only the interrupted (and optionally failed) items with the
// job's original options and attribution, after reconciling them against what is already in the library.
// Imports are idempotent (URLs by source_url, folder files by destination + size).

const MEDIA_EXT = new Set([
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v', '.wmv', '.flv', '.mxf',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif',
])
const ANSI_RE = /\x1b\[[0-9;]*m/g
export const MAX_URLS = 500
const MAX_JOBS = 50

const jobs = new Map()
let queue = Promise.resolve()

const KEEP_JOBS = 200
const ACTIVE_ITEM = ['pending', 'downloading', 'copying']
// Fields that are not options of the job (everything else is stored in params_json).
const NOT_PARAMS = new Set(['id', 'kind', 'status', 'created_at', 'started_at', 'finished_at', 'items', 'scan', 'agent'])

const agentRecord = (agent) => (agent ? { tokenId: agent.tokenId ?? null, name: agent.name ?? null, userId: agent.userId ?? null } : null)

function persistJob(job) {
  try {
    const db = getDb()
    const params = Object.fromEntries(Object.entries(job).filter(([k]) => !NOT_PARAMS.has(k)))
    db.transaction(() => {
      db.prepare(`INSERT INTO import_jobs (id, kind, status, params_json, agent_json, scan_json, created_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, params_json = excluded.params_json, scan_json = excluded.scan_json,
          started_at = excluded.started_at, finished_at = excluded.finished_at`)
        .run(job.id, job.kind, job.status, JSON.stringify(params), JSON.stringify(job.agent ?? null), job.scan === undefined ? null : JSON.stringify(job.scan),
          job.created_at, job.started_at ?? null, job.finished_at)
      job.items.forEach((_, i) => writeItem(db, job, i))
    })()
  } catch (err) { console.error('import job persist failed:', err.message) }
}

function writeItem(db, job, i) {
  const { input, status, ...rest } = job.items[i]
  db.prepare(`INSERT INTO import_job_items (job_id, idx, input, status, data_json) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(job_id, idx) DO UPDATE SET status = excluded.status, data_json = excluded.data_json`)
    .run(job.id, i, input, status, JSON.stringify(rest))
}

function persistItem(job, it) {
  try { writeItem(getDb(), job, job.items.indexOf(it)) } catch (err) { console.error('import item persist failed:', err.message) }
}

function newJob(kind, inputs, extra = {}, agent = null) {
  const job = {
    id: randomUUID().slice(0, 8), kind, status: 'queued',
    created_at: new Date().toISOString(), started_at: null, finished_at: null,
    ...extra,
    agent: agentRecord(agent),
    items: inputs.map((input) => ({ input, status: 'pending' })),
  }
  jobs.set(job.id, job)
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value)
  return job
}

let loadedFor = null
// Test seam: forget the cache so the next call reloads from SQLite (what a restart does).
export function reloadJobs() { loadedFor = null }
// Load the newest jobs from SQLite once per database. Anything still queued/running was cut off by a restart.
export function loadJobs() {
  const db = getDb()
  if (loadedFor === db) return
  loadedFor = db
  jobs.clear()
  queue = Promise.resolve()
  const rows = db.prepare('SELECT * FROM import_jobs ORDER BY created_at DESC, id DESC LIMIT ?').all(MAX_JOBS).reverse()
  for (const r of rows) {
    const job = {
      id: r.id, kind: r.kind, status: r.status, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
      ...JSON.parse(r.params_json), agent: r.agent_json ? JSON.parse(r.agent_json) : null,
      items: db.prepare('SELECT * FROM import_job_items WHERE job_id = ? ORDER BY idx').all(r.id)
        .map((i) => ({ input: i.input, status: i.status, ...JSON.parse(i.data_json) })),
    }
    if (r.scan_json) job.scan = JSON.parse(r.scan_json)
    if (job.status === 'queued' || job.status === 'running') {
      job.status = 'interrupted'
      job.finished_at = new Date().toISOString()
      for (const it of job.items) if (ACTIVE_ITEM.includes(it.status)) { it.status = 'interrupted'; it.error = 'Interrupted by a server restart'; it.error_code = 'interrupted' }
      persistJob(job)
    }
    jobs.set(job.id, job)
  }
}

function prune() {
  try {
    getDb().prepare(`DELETE FROM import_jobs WHERE status NOT IN ('queued', 'running') AND id NOT IN
      (SELECT id FROM import_jobs ORDER BY created_at DESC, id DESC LIMIT ?)`).run(KEEP_JOBS)
  } catch { /* best effort */ }
}

function summarize(job, { onlyProblems = false } = {}) {
  const counts = {}
  for (const it of job.items) counts[it.status] = (counts[it.status] || 0) + 1
  const done = job.status === 'done' || job.status === 'interrupted'
  const retryable = job.status === 'interrupted' || (job.status === 'done' && !!counts.interrupted)
  const { agent, ...pub } = job
  return {
    ...pub, items: onlyProblems ? job.items.filter((i) => i.status === 'failed' || i.status === 'interrupted') : job.items,
    counts, done, ...(retryable ? { retryable: true } : {}),
  }
}

// Runs jobs one at a time. `worker(job)` processes the items that are still pending.
function enqueue(job, worker) {
  queue = queue.then(async () => {
    job.status = 'running'
    job.started_at ??= new Date().toISOString()
    job.finished_at = null
    persistJob(job)
    try { await worker(job) } catch (err) {
      for (const it of job.items) if (ACTIVE_ITEM.includes(it.status)) { it.status = 'failed'; it.error = err.message }
    }
    job.status = 'done'
    job.finished_at = new Date().toISOString()
    persistJob(job)
    prune()
  })
}

export function getJob(id, opts) {
  loadJobs()
  const job = jobs.get(id)
  return job ? summarize(job, opts) : null
}

export function listJobs() {
  loadJobs()
  return [...jobs.values()].reverse().map((j) => ({ ...summarize(j), items: undefined }))
}

// Failed items of the jobs still in memory (newest first), for the health check.
export function recentFailures(limit = 50) {
  loadJobs()
  const out = []
  for (const j of [...jobs.values()].reverse()) for (const it of j.items) if (it.status === 'failed' || it.status === 'interrupted') out.push({ job_id: j.id, kind: j.kind, input: it.input, error: it.error, error_code: it.error_code ?? null })
  return out.slice(0, limit)
}

// ---- pasted lists / CSV -----------------------------------------------------------------------------------

function parseCsv(text) {
  const delim = (text.split(/\r?\n/, 1)[0].match(/\t/g) || []).length > (text.split(/\r?\n/, 1)[0].match(/,/g) || []).length ? '\t' : ','
  const rows = []; let row = [], cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') q = false; else cell += c }
    else if (c === '"') q = true
    else if (c === delim) { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += c
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows.filter((r) => r.some((x) => x.trim()))
}
const ALIASES = { url: ['url', 'link', 'post_url', 'href', 'source_url'], uploader: ['uploader', 'author', 'creator', 'poster', 'name'], description: ['description', 'caption', 'text', 'title'], source_post_id: ['source_post_id', 'post_id', 'activity_id', 'id'] }

// Pasted text -> [{url, uploader?, description?, source_post_id?}]. Lines mode finds every http(s) URL in the text;
// CSV mode (header row with a url/link column; comma or tab separated) also reads uploader/author, description/caption, post_id.
export function parseImportList(text, format = 'auto') {
  if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'text must be a non-empty string')
  if (!['auto', 'lines', 'csv'].includes(format)) throw new HttpError(400, 'format must be auto, lines or csv')
  const warnings = []
  let items = []
  const rows = format === 'lines' ? null : parseCsv(text.replace(/^\uFEFF/, ''))
  const header = rows?.[0]?.map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'))
  const col = (k) => header?.findIndex((h) => ALIASES[k].includes(h)) ?? -1
  if (rows && col('url') >= 0) {
    for (const [i, r] of rows.slice(1).entries()) {
      const get = (k) => (col(k) >= 0 ? (r[col(k)] ?? '').trim() : '')
      const url = get('url')
      if (!/^https?:\/\//i.test(url)) { warnings.push(`row ${i + 2}: no http(s) url, skipped`); continue }
      const it = { url }
      for (const k of ['uploader', 'description', 'source_post_id']) if (get(k)) it[k] = get(k)
      items.push(it)
    }
  } else if (format === 'csv') throw new HttpError(400, 'CSV needs a header row with a url (or link) column')
  else {
    items = [...new Set((text.match(/https?:\/\/[^\s<>"')\]]+/g) || []).map((u) => u.replace(/[.,;:!?]+$/, '')))].map((url) => ({ url }))
  }
  if (!items.length) throw new HttpError(400, 'No http(s) URLs found in the text')
  if (items.length > MAX_URLS) throw new HttpError(400, `Found ${items.length} URLs; at most ${MAX_URLS} per call. Split the list.`)
  return { items, warnings }
}

// ---- URLs -------------------------------------------------------------------------------------------------

function download(url, { outputDir, writeInfo } = {}) {
  return new Promise((resolve) => {
    const args = buildYtdlpArgs(url, { outputDir, writeInfo, shortNames: true, infoDir: outputDir })
    args.splice(-1, 0, '--no-progress', '--print', 'after_move:filepath')
    const proc = spawn('python3', args)
    let out = ''; let err = ''
    proc.stdout.on('data', (d) => { out += d })
    proc.stderr.on('data', (d) => { err += d })
    proc.on('error', (e) => resolve({ ok: false, error: `Could not run yt-dlp: ${e.message}` }))
    proc.on('close', (code) => {
      if (code !== 0) {
        const lines = err.replace(ANSI_RE, '').split('\n').map((l) => l.trim()).filter(Boolean)
        return resolve({ ok: false, error: lines.filter((l) => /error/i.test(l)).pop() || lines.pop() || `yt-dlp exited with code ${code}` })
      }
      const files = out.replace(ANSI_RE, '').split('\n').map((l) => l.trim()).filter(Boolean)
      resolve({ ok: true, filepath: files[files.length - 1] })
    })
  })
}

// Network / process seams, replaceable in tests.
// Post metadata without downloading (yt-dlp --dump-json). null when it cannot be read.
function fetchInfo(url) {
  return new Promise((resolve) => {
    const proc = spawn('python3', buildInfoArgs(url))
    let out = ''
    proc.stdout.on('data', (d) => { out += d })
    proc.on('error', () => resolve(null))
    proc.on('close', (code) => { try { resolve(code === 0 ? JSON.parse(out) : null) } catch { resolve(null) } })
  })
}

export const hooks = { download, fetchPage, fetchInfo, downloadPost: downloadLinkedInItems }

// A file name stem of at most `max` BYTES (UTF-8): never cuts a character in half, strips "/", "\\", control
// characters and leading dots, collapses whitespace.
export function safeFilenameStem(s, max = 120) {
  const clean = String(s ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029/\\]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '')
  let out = '', bytes = 0
  for (const ch of clean) { const b = Buffer.byteLength(ch); if (bytes + b > max) break; out += ch; bytes += b }
  return out.trim().replace(/[. ]+$/, '')
}

// "[<id>] <title>" within 120 bytes (the id prefix is kept: the notes import finds the file by it), plus the extension.
export function libraryFilename(id, title, ext) {
  const prefix = id ? `[${safeFilenameStem(id, 60)}]` : ''
  const room = 120 - Buffer.byteLength(prefix) - 1
  const t = room > 0 ? safeFilenameStem(title, room) : ''
  return `${[prefix, t].filter(Boolean).join(' ') || 'video'}${ext}`
}

// uploader / description / source_post_id from a yt-dlp info dict (LinkedIn gaps filled from the post page).
const str = (v) => (typeof v === 'string' ? v.trim() : '')
async function metaFromInfo(info) {
  if (!info) return {}
  let i = info
  try { i = await enrichLinkedIn(info) } catch {}
  const out = {}
  const uploader = str(i.uploader) || str(i.channel) || str(i.creator)
  if (uploader) out.uploader = uploader.slice(0, 200)
  if (str(i.description)) out.description = str(i.description).slice(0, 20000)
  if (i.id != null && String(i.id).trim()) out.source_post_id = String(i.id).trim().slice(0, 200)
  return out
}

export const ON_DUPLICATE = ['skip', 'enrich', 'import_anyway']
const MAX_FIELD = { uploader: 200, description: 20000, source_post_id: 200 }

// Scratch space for downloads that are only looked at (dry runs, match_candidates) or decided on before they enter
// the library. Inside MEDIA_DIR so the final move is a rename, hidden so the scanner never indexes it.
export const importTmpRoot = () => path.join(config.mediaDir, '.import-tmp')
async function tmpDir() { await fs.mkdir(importTmpRoot(), { recursive: true }); return fs.mkdtemp(path.join(importTmpRoot(), 'dl-')) }

// Downloads a URL to scratch space and fingerprints it. Returns { filepath, fingerprint, duration, size, remove }.
export async function downloadAndProbe(url, { writeInfo = false } = {}) {
  const dir = await tmpDir()
  const remove = () => fs.rm(dir, { recursive: true, force: true })
  try {
    const res = await hooks.download(url, { outputDir: dir, writeInfo })
    if (!res.ok) throw new HttpError(422, res.error)
    const fp = await fingerprintFile(res.filepath, { fileType: 'video' })
    return { filepath: res.filepath, ...fp, remove }
  } catch (err) { await remove(); throw err }
}

// What kind of LinkedIn post a URL is, when we can tell (needs a page fetch; null elsewhere or when offline).
async function linkedInPost(url) {
  if (!isLinkedInUrl(url)) return null
  try {
    const { finalUrl, html } = await hooks.fetchPage(url)
    return { finalUrl, ...extractLinkedInPost(html) }
  } catch { return null }
}

const FILL = ['uploader', 'description', 'source_post_id']

// Per-item input: strings or { url, uploader, description, source_post_id }. Returns [{ url, meta }] (first win on repeated urls).
export function normalizeUrlItems({ urls, items }) {
  const raw = []
  if (urls !== undefined) {
    if (!Array.isArray(urls) || urls.some((u) => typeof u !== 'string')) throw new HttpError(400, 'urls must be an array of strings')
    raw.push(...urls.map((url) => ({ url })))
  }
  if (items !== undefined) {
    if (!Array.isArray(items)) throw new HttpError(400, 'items must be an array of {url, uploader?, description?, source_post_id?}')
    raw.push(...items)
  }
  if (raw.length === 0) throw new HttpError(400, 'urls (or items) must be a non-empty array')
  if (raw.length > MAX_URLS) throw new HttpError(400, `At most ${MAX_URLS} urls per job`)
  const seen = new Set(), out = []
  raw.forEach((it, i) => {
    if (!it || typeof it !== 'object' || Array.isArray(it) || typeof it.url !== 'string') throw new HttpError(400, `items[${i}] needs a string "url"`)
    const unknown = Object.keys(it).filter((k) => !['url', ...FILL].includes(k))
    if (unknown.length) throw new HttpError(400, `items[${i}]: unknown field(s) ${unknown.join(', ')}`)
    const meta = {}
    for (const k of FILL) {
      if (it[k] === undefined || it[k] === null || it[k] === '') continue
      const v = typeof it[k] === 'number' && k === 'source_post_id' ? String(it[k]) : it[k]
      if (typeof v !== 'string' || v.length > MAX_FIELD[k]) throw new HttpError(400, `items[${i}].${k} must be a string of at most ${MAX_FIELD[k]} characters`)
      meta[k] = v.trim()
    }
    const url = it.url.trim()
    if (!url || seen.has(url)) return
    seen.add(url)
    out.push({ url, meta })
  })
  return out
}

function findExisting(db, url, postId) {
  const byUrl = db.prepare('SELECT id FROM files WHERE source_url = ? AND deleted_at IS NULL ORDER BY id LIMIT 1').get(url)
  if (byUrl) return { id: byUrl.id, basis: 'source_url' }
  if (postId) {
    const byPost = db.prepare('SELECT id FROM files WHERE source_post_id = ? AND deleted_at IS NULL ORDER BY id LIMIT 1').get(postId)
    if (byPost) return { id: byPost.id, basis: 'source_post_id' }
  }
  return null
}

// Fills the existing file's EMPTY source fields from the item (never overwrites). Returns the fields it set.
function enrichExisting(db, fileId, url, meta, { agent, dryRun }) {
  const row = db.prepare('SELECT uploader_name, description, source_post_id, source_url FROM files WHERE id = ?').get(fileId)
  const empty = (v) => v == null || !String(v).trim()
  const update = {}
  if (meta.uploader && empty(row.uploader_name)) update.uploader = meta.uploader
  if (meta.description && empty(row.description)) update.description = meta.description
  if (meta.source_post_id && empty(row.source_post_id)) update.source_post_id = meta.source_post_id
  if (empty(row.source_url)) update.source_url = url
  const fields = Object.keys(update)
  if (!fields.length) return { fields }
  if (dryRun) return { fields }
  const { status, body } = runBatch(db, { updates: [{ file_id: fileId, ...update }] }, { agent, action: 'import.enrich' })
  if (status !== 200) return { fields: [], error: body.error }
  return { fields, activity_id: body.activity_id }
}

async function uniqueDest(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length)
  for (let n = 1; n < 1000; n++) {
    const candidate = path.join(dir, n === 1 ? name : `${base} (${n})${ext}`)
    if (!(await fs.stat(candidate).then(() => true, () => false))) return candidate
  }
  throw new Error('Could not find a free file name')
}

async function processUrlItem(job, it, { db, by, agent }) {
  const { dry_run: dryRun, on_duplicate: onDup, min_similarity: minSim } = job
  const meta = it.meta || {}
  const url = it.input

  const handleDuplicate = (existing, basis, similarity, details = meta) => {
    it.status = 'duplicate'
    it.file_id = existing.id
    it.duplicate_of = existing.id
    it.duplicate_basis = basis
    if (similarity != null) it.similarity = similarity
    it.would = onDup === 'enrich' ? 'enrich' : 'skip'
    it.note = basis === 'content' ? `Same content as file ${existing.id} (similarity ${similarity})` : `Already in the library as file ${existing.id} (same ${basis.replace('_', ' ')})`
    if (onDup === 'enrich') {
      const r = enrichExisting(db, existing.id, url, details, { agent, dryRun })
      it.enrich_fields = r.fields
      if (r.activity_id) it.activity_id = r.activity_id
      if (r.error) it.note += `; could not enrich: ${r.error}`
    }
  }

  // LinkedIn: one fetch tells us whether this is a multi-video post (not importable here) and the post id.
  const post = await linkedInPost(url)
  let multiN = 0
  if (post) {
    const n = post.items.length
    if (n === 1 && post.items[0].kind === 'image') {
      it.status = 'failed'; it.error_code = 'not_a_video'; it.error = 'This LinkedIn post contains an image or animated GIF, not a video; import it from the MotionBase web UI.'
      return
    }
    if (n > 1) multiN = n
    if (!meta.source_post_id && post.post?.postId) it.meta = { ...meta, source_post_id: post.post.postId }
  }
  const m = it.meta || meta

  if (onDup !== 'import_anyway' && it.status === 'pending') {
    const exact = findExisting(db, url, m.source_post_id)
    if (exact) {
      // enrich with nothing explicit to enrich from: read the post's metadata (no download)
      let details = m
      if (onDup === 'enrich' && (!m.uploader || !m.description || !m.source_post_id)) details = { ...(await metaFromInfo(await hooks.fetchInfo(url).catch(() => null))), ...m }
      return handleDuplicate(exact, exact.basis, 1, details)
    }
  }

  if (multiN) {
    it.media_count = multiN
    if (job.multi_video !== 'import_all') {
      it.status = 'failed'; it.error_code = 'multi_video_post'
      it.error = `This LinkedIn post has ${multiN} videos/clips. import_urls skips multi-video posts unless multi_video: "import_all" is set (then all clips are imported and grouped as one entry), or import it from the MotionBase web UI (Add > From URL).`
      return
    }
    if (dryRun) { it.status = 'would_import'; it.would = 'import_group'; it.note = `Multi-video post: would import ${multiN} clips as one group`; return }
    it.status = 'downloading'
    const before = new Set(await listMediaFiles().catch(() => []))
    const files = await hooks.downloadPost({ items: post.items, post: post.post, finalUrl: post.finalUrl, mediaDir: config.mediaDir, tmpDir: path.join(config.dataDir, 'import-tmp'), send: () => {} })
    if (!files.length) { it.status = 'failed'; it.error = 'No videos could be downloaded from this post'; return }
    for (const f of await listMediaFiles()) if (!before.has(f)) claimUpload(f, { source: 'import', by, detail: { url } })
    await runScanAndWait()
    for (const f of files) db.prepare("UPDATE files SET notes = ? WHERE filename = ? AND (notes IS NULL OR TRIM(notes) = '')").run(f.notes, f.filename)
    const rows = files.map((f) => db.prepare('SELECT id FROM files WHERE filename = ? ORDER BY id DESC').get(f.filename)).filter(Boolean)
    if (!rows.length) { it.status = 'failed'; it.error = 'Downloaded but could not be indexed'; return }
    try { it.group_id = groupImportedFiles(db, files.map((f) => f.filename), { title: postGroupTitle(post.post), by, userId: agent?.userId ?? null }) } catch (e) { it.note = `Could not group the clips (${e.message})` }
    for (const r of rows) {
      db.prepare(`UPDATE files SET source_url = ?, uploader_name = COALESCE(?, uploader_name, ?), description = COALESCE(?, description),
        source_post_id = COALESCE(?, source_post_id) WHERE id = ?`).run(url, m.uploader ?? null, post.post?.author ?? null, m.description ?? null, m.source_post_id ?? null, r.id)
    }
    it.file_ids = rows.map((r) => r.id); it.file_id = rows[0].id; it.status = 'imported'
    return
  }

  // Download to scratch space, fingerprint, compare with the library, then either drop it or move it in.
  it.status = 'downloading'
  const dir = await tmpDir()
  const cleanup = () => fs.rm(dir, { recursive: true, force: true })
  try {
    const res = await hooks.download(url, { outputDir: dir, writeInfo: true })
    if (!res.ok) { it.status = 'failed'; it.error = res.error; return }
    // metadata yt-dlp saved next to the download; explicit values from the caller win over it
    let infoFile = null, info = null
    try { infoFile = (await fs.readdir(dir)).find((n) => n.endsWith('.info.json')); if (infoFile) info = JSON.parse(await fs.readFile(path.join(dir, infoFile), 'utf8')) } catch { info = null }
    const mm = { ...(await metaFromInfo(info)), ...m }
    let fp = null
    try { fp = await fingerprintFile(res.filepath, { fileType: 'video' }) } catch (err) { it.fingerprint_error = err.message }
    if (fp) { it.duration = fp.duration; it.file_size = fp.size }

    if (onDup !== 'import_anyway' && fp) {
      const { matches } = await findMatches(db, fp, { minSimilarity: minSim, limit: 1 })
      if (matches[0]) return handleDuplicate({ id: matches[0].file_id }, 'content', matches[0].similarity, mm)
    }

    // Final name from the title (byte-safe, at most ~120 bytes), not from the download's short name
    const ext = path.extname(res.filepath)
    const stem = path.basename(res.filepath, ext)
    const name = info ? libraryFilename(info.id ?? stem, info.title, ext) : libraryFilename('', stem, ext)
    it.final_filename = name
    const dest = path.join(config.mediaDir, name)
    const pathRow = db.prepare('SELECT id FROM files WHERE filepath = ? AND deleted_at IS NULL').get(dest)
    if (pathRow && onDup !== 'import_anyway') return handleDuplicate(pathRow, 'path', 1, mm)

    it.details = { uploader: mm.uploader ?? null, description: mm.description ? mm.description.slice(0, 200) : null, source_post_id: mm.source_post_id ?? null, source_url: url }
    if (dryRun) { it.status = 'would_import'; it.would = 'import'; return }

    const finalDest = await uniqueDest(config.mediaDir, name)
    if (infoFile) await fs.copyFile(path.join(dir, infoFile), path.join(importMetaDir(), infoFile)).catch(() => {})
    await fs.rename(res.filepath, finalDest)
    it.final_filename = path.basename(finalDest)
    claimUpload(finalDest, { source: 'import', by, detail: { url } })
    await runScanAndWait()
    try { await applyImportMeta(db, importMetaDir()) } catch {}
    const row = db.prepare('SELECT id FROM files WHERE filepath = ?').get(finalDest)
    if (!row) { it.status = 'failed'; it.error = 'Downloaded but could not be indexed (unsupported file type?)'; return }
    it.file_id = row.id
    db.prepare(`UPDATE files SET source_url = ?, uploader_name = COALESCE(?, uploader_name), description = COALESCE(?, description),
      source_post_id = COALESCE(?, source_post_id), fingerprint = COALESCE(?, fingerprint) WHERE id = ?`)
      .run(url, mm.uploader ?? null, mm.description ?? null, mm.source_post_id ?? null, fp?.fingerprint ?? null, row.id)
    it.status = 'imported'
  } finally { await cleanup() }
}

/**
 * Start a URL import job. `urls` (strings) and/or `items` ({url, uploader, description, source_post_id}).
 *   dry_run:      download to scratch space and report what would happen per item (duplicate_of, similarity), importing nothing
 *   on_duplicate: skip (default) | enrich (fill the existing file's empty source fields) | import_anyway
 *   min_similarity: content match threshold (default 0.9)
 * A duplicate is an existing file with the same source_url / source_post_id, or (after downloading) the same
 * content: close duration and a similar perceptual fingerprint.
 */
export function startUrlImport(input, agent) {
  const body = Array.isArray(input) ? { urls: input } : input || {}
  const { dry_run = false, on_duplicate = 'skip', min_similarity = DEFAULT_MIN_SIMILARITY, multi_video = 'error' } = body
  if (!['error', 'import_all'].includes(multi_video)) throw new HttpError(400, 'multi_video must be "error" or "import_all"')
  if (typeof dry_run !== 'boolean') throw new HttpError(400, 'dry_run must be a boolean')
  if (!ON_DUPLICATE.includes(on_duplicate)) throw new HttpError(400, `on_duplicate must be one of ${ON_DUPLICATE.join(', ')}`)
  if (typeof min_similarity !== 'number' || min_similarity < 0.5 || min_similarity > 1) throw new HttpError(400, 'min_similarity must be a number between 0.5 and 1')
  const entries = normalizeUrlItems(body)
  const db = getDb()
  loadJobs()
  const job = newJob('urls', entries.map((e) => e.url), { dry_run, on_duplicate, min_similarity, multi_video }, agent)
  job.items.forEach((it, i) => { if (Object.keys(entries[i].meta).length) it.meta = entries[i].meta })

  for (const it of job.items) {
    if (!/^https?:\/\//i.test(it.input)) { it.status = 'failed'; it.error = 'Not an http/https URL'; continue }
    // Skipping needs no work, so report it straight away; enrich / content checks happen in the job.
    if (on_duplicate === 'skip') {
      const dup = findExisting(db, it.input, it.meta?.source_post_id)
      if (dup) {
        it.status = 'duplicate'; it.file_id = dup.id; it.duplicate_of = dup.id; it.duplicate_basis = dup.basis; it.would = 'skip'
        it.note = dup.basis === 'source_url' ? 'Already imported from this URL' : 'Already in the library (same source post id)'
      }
    }
  }

  enqueue(job, urlWorker)
  return summarize(job)
}

async function urlWorker(job) {
  const db = getDb()
  const agent = job.agent
  const by = actorFromAgent(agent)
  try { mkdirSync(importMetaDir(), { recursive: true }) } catch {}
  for (const it of job.items) {
    if (it.status !== 'pending') continue
    try { await processUrlItem(job, it, { db, by, agent }) } catch (err) { it.status = 'failed'; it.error = err.message }
    persistItem(job, it)
  }
}

// ---- folders ----------------------------------------------------------------------------------------------

async function walk(dir, out = []) {
  let entries
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full, out)
    else if (e.isFile() && MEDIA_EXT.has(path.extname(e.name).toLowerCase())) out.push(full)
  }
  return out
}

const isInside = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function realOrNull(p) { try { return await fs.realpath(p) } catch { return null } }

export async function allowedRoots() {
  const roots = []
  for (const d of [config.mediaDir, ...config.importDirs]) { const r = await realOrNull(d); if (r) roots.push(r) }
  return roots
}

export async function startFolderImport(folder, agent, { mode = 'copy' } = {}) {
  if (typeof folder !== 'string' || !folder.trim()) throw new HttpError(400, 'path is required')
  if (!['copy', 'link'].includes(mode)) throw new HttpError(400, 'mode must be "copy" or "link"')
  const roots = await allowedRoots()
  const src = await realOrNull(path.resolve(folder))
  if (!src || !(await fs.stat(src)).isDirectory()) throw new HttpError(404, `Not a directory on the MotionBase server: ${folder}`)
  if (!roots.some((r) => isInside(r, src))) {
    throw new HttpError(403, `Folder is outside the allowed import locations (${[config.mediaDir, ...config.importDirs].join(', ')}). Mount it there, or set IMPORT_DIR / IMPORT_ALLOWED_DIRS.`)
  }

  loadJobs()
  const files = await walk(src)
  const mediaReal = (await realOrNull(config.mediaDir)) || config.mediaDir
  const job = newJob('folder', files, { source: src, mode, in_place: isInside(mediaReal, src) }, agent)
  enqueue(job, folderWorker)
  return summarize(job)
}

async function folderWorker(job) {
  const db = getDb()
  const by = actorFromAgent(job.agent)
  const { source: src, mode } = job
  const mediaReal = (await realOrNull(config.mediaDir)) || config.mediaDir

  if (job.in_place) {
    job.scan = await runScanAndWait()
    for (const it of job.items) {
      if (it.status !== 'pending' && it.status !== 'in_place') continue
      it.status = 'in_place'
      const row = db.prepare('SELECT id FROM files WHERE filepath IN (?, ?)').get(it.input, path.join(config.mediaDir, path.relative(mediaReal, it.input)))
      if (row) it.file_id = row.id
      else { it.status = 'failed'; it.error = 'Not indexed (unreadable or unsupported file)' }
    }
    return
  }

  const destRoot = path.join(config.mediaDir, 'imports', path.basename(src))
  for (const it of job.items) {
    if (it.status !== 'pending') continue
    const dest = path.join(destRoot, path.relative(src, it.input))
    it.status = 'copying'
    try {
      const [s, d] = await Promise.all([fs.stat(it.input), fs.stat(dest).catch(() => null)])
      if (d && d.size === s.size) { it.status = 'duplicate'; it.dest = dest; it.note = 'Already copied (same path and size)'; persistItem(job, it); continue }
      await fs.mkdir(path.dirname(dest), { recursive: true })
      claimUpload(dest, { source: 'import', by, detail: { folder: src } })
      if (mode === 'link') { try { await fs.link(it.input, dest) } catch { await fs.copyFile(it.input, dest) } } else await fs.copyFile(it.input, dest)
      it.status = 'imported'
      it.dest = dest
    } catch (err) { it.status = 'failed'; it.error = err.message }
    persistItem(job, it)
  }
  job.scan = await runScanAndWait()
  for (const it of job.items) {
    if (it.dest && it.status !== 'failed') {
      const row = db.prepare('SELECT id FROM files WHERE filepath = ?').get(it.dest)
      if (row) it.file_id = row.id
      else if (it.status === 'imported') { it.status = 'failed'; it.error = 'Copied but not indexed' }
    }
  }
}

// ---- retry after an interruption -------------------------------------------------------------------------

// Items whose outcome is already in the library: a URL item whose file arrived (by source_url) after the job
// was created. Marked imported instead of being downloaded again, so clips never double up, even with
// on_duplicate: "import_anyway".
function reconcileUrlItem(db, job, it) {
  const row = db.prepare('SELECT id, group_id FROM files WHERE source_url = ? AND deleted_at IS NULL AND datetime(date_added) >= datetime(?) ORDER BY id LIMIT 1').get(it.input, job.created_at)
  if (!row) return false
  it.status = 'imported'; it.file_id = row.id
  if (row.group_id) it.group_id = row.group_id
  it.note = 'Completed before the restart (found in the library)'
  delete it.error; delete it.error_code
  return true
}

/**
 * Re-run an interrupted job. Only items that were interrupted (and failed ones with include_failed) run again,
 * with the job's original options and attribution; finished items are left alone.
 */
export function retryJob(id, { includeFailed = false } = {}) {
  loadJobs()
  const job = jobs.get(id)
  if (!job) throw new HttpError(404, `No import job ${id}`)
  if (job.status === 'queued' || job.status === 'running') throw new HttpError(409, 'This job is still running')
  const db = getDb()
  let n = 0
  for (const it of job.items) {
    if (it.status === 'interrupted' || (includeFailed && it.status === 'failed')) {
      it.status = 'pending'; delete it.error; delete it.error_code
      if (job.kind === 'urls' && reconcileUrlItem(db, job, it)) continue
      n++
    }
  }
  if (!n && !job.items.some((i) => i.status === 'pending')) { persistJob(job); return summarize(job) }
  job.status = 'queued'
  enqueue(job, job.kind === 'folder' ? folderWorker : urlWorker)
  return summarize(job)
}
