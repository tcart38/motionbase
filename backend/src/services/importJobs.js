import { spawn } from 'child_process'
import { promises as fs, mkdirSync } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { HttpError } from './errors.js'
import { actorFromAgent } from './history.js'
import { applyImportMeta } from './importMeta.js'
import { runBatch } from './agentUpdates.js'
import { fingerprintFile, findMatches, DEFAULT_MIN_SIMILARITY } from './fingerprint.js'
import { isLinkedInUrl, fetchPage, extractLinkedInPost } from './linkedinPost.js'
import { claimUpload, listMediaFiles, runScanAndWait } from './scanner.js'
import { buildYtdlpArgs, importMetaDir } from '../routes/import.js'

// Background import jobs for the agent API / MCP. Jobs live in memory (last 50); imports are idempotent
// (URLs are de-duplicated by source_url, folder files by destination + size), so after a restart just
// submit the same list again.

const MEDIA_EXT = new Set([
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v', '.wmv', '.flv', '.mxf',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif',
])
const ANSI_RE = /\x1b\[[0-9;]*m/g
export const MAX_URLS = 500
const MAX_JOBS = 50

const jobs = new Map()
let queue = Promise.resolve()

function newJob(kind, inputs, extra = {}) {
  const job = {
    id: randomUUID().slice(0, 8), kind, status: 'queued',
    created_at: new Date().toISOString(), finished_at: null,
    ...extra,
    items: inputs.map((input) => ({ input, status: 'pending' })),
  }
  jobs.set(job.id, job)
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value)
  return job
}

function summarize(job, { onlyProblems = false } = {}) {
  const counts = {}
  for (const it of job.items) counts[it.status] = (counts[it.status] || 0) + 1
  const done = job.status === 'done'
  return { ...job, items: onlyProblems ? job.items.filter((i) => i.status === 'failed') : job.items, counts, done }
}

function enqueue(job, worker) {
  queue = queue.then(async () => {
    job.status = 'running'
    try { await worker(job) } catch (err) {
      for (const it of job.items) if (['pending', 'downloading', 'copying'].includes(it.status)) { it.status = 'failed'; it.error = err.message }
    }
    job.status = 'done'
    job.finished_at = new Date().toISOString()
  })
}

export function getJob(id, opts) {
  const job = jobs.get(id)
  return job ? summarize(job, opts) : null
}

export function listJobs() {
  return [...jobs.values()].reverse().map((j) => ({ ...summarize(j), items: undefined }))
}

// ---- URLs -------------------------------------------------------------------------------------------------

function download(url, { outputDir, writeInfo } = {}) {
  return new Promise((resolve) => {
    const args = buildYtdlpArgs(url, { outputDir, writeInfo })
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
export const hooks = { download, fetchPage }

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

async function removeNewMetaFiles(before) {
  try { for (const n of await fs.readdir(importMetaDir())) if (n.endsWith('.info.json') && !before.has(n)) await fs.rm(path.join(importMetaDir(), n), { force: true }) } catch {}
}

async function processUrlItem(job, it, { db, by, agent }) {
  const { dry_run: dryRun, on_duplicate: onDup, min_similarity: minSim } = job
  const meta = it.meta || {}
  const url = it.input

  const handleDuplicate = (existing, basis, similarity) => {
    it.status = 'duplicate'
    it.file_id = existing.id
    it.duplicate_of = existing.id
    it.duplicate_basis = basis
    if (similarity != null) it.similarity = similarity
    it.would = onDup === 'enrich' ? 'enrich' : 'skip'
    it.note = basis === 'content' ? `Same content as file ${existing.id} (similarity ${similarity})` : `Already in the library as file ${existing.id} (same ${basis.replace('_', ' ')})`
    if (onDup === 'enrich') {
      const r = enrichExisting(db, existing.id, url, meta, { agent, dryRun })
      it.enrich_fields = r.fields
      if (r.activity_id) it.activity_id = r.activity_id
      if (r.error) it.note += `; could not enrich: ${r.error}`
    }
  }

  // LinkedIn: one fetch tells us whether this is a multi-video post (not importable here) and the post id.
  const post = await linkedInPost(url)
  if (post) {
    const n = post.items.length
    if (n > 1) {
      it.status = 'failed'; it.error_code = 'multi_video_post'; it.media_count = n
      it.error = `This LinkedIn post has ${n} videos/clips. import_urls only imports single-video posts, so it was not downloaded. Import it from the MotionBase web UI (Add > From URL), which downloads every clip and groups them, or submit each clip's direct media URL.`
      return
    }
    if (n === 1 && post.items[0].kind === 'image') {
      it.status = 'failed'; it.error_code = 'not_a_video'; it.error = 'This LinkedIn post contains an image or animated GIF, not a video; import it from the MotionBase web UI.'
      return
    }
    if (!meta.source_post_id && post.post?.postId) it.meta = { ...meta, source_post_id: post.post.postId }
  }
  const m = it.meta || meta

  if (onDup !== 'import_anyway' && it.status === 'pending') {
    const exact = findExisting(db, url, m.source_post_id)
    if (exact) return handleDuplicate(exact, exact.basis, 1)
  }

  // Download to scratch space, fingerprint, compare with the library, then either drop it or move it in.
  it.status = 'downloading'
  const metaBefore = new Set(await fs.readdir(importMetaDir()).catch(() => []))
  const dir = await tmpDir()
  const cleanup = () => fs.rm(dir, { recursive: true, force: true })
  try {
    const res = await hooks.download(url, { outputDir: dir, writeInfo: !dryRun })
    if (!res.ok) { it.status = 'failed'; it.error = res.error; await removeNewMetaFiles(metaBefore); return }
    let fp = null
    try { fp = await fingerprintFile(res.filepath, { fileType: 'video' }) } catch (err) { it.fingerprint_error = err.message }
    if (fp) { it.duration = fp.duration; it.file_size = fp.size }

    if (onDup !== 'import_anyway' && fp) {
      const { matches } = await findMatches(db, fp, { minSimilarity: minSim, limit: 1 })
      if (matches[0]) { await removeNewMetaFiles(metaBefore); return handleDuplicate({ id: matches[0].file_id }, 'content', matches[0].similarity) }
    }

    const name = path.basename(res.filepath)
    const dest = path.join(config.mediaDir, name)
    const pathRow = db.prepare('SELECT id FROM files WHERE filepath = ? AND deleted_at IS NULL').get(dest)
    if (pathRow && onDup !== 'import_anyway') { await removeNewMetaFiles(metaBefore); return handleDuplicate(pathRow, 'path', 1) }

    if (dryRun) { it.status = 'would_import'; it.would = 'import'; return }

    const finalDest = await uniqueDest(config.mediaDir, name)
    await fs.rename(res.filepath, finalDest)
    claimUpload(finalDest, { source: 'import', by, detail: { url } })
    await runScanAndWait()
    try { await applyImportMeta(db, importMetaDir()) } catch {}
    const row = db.prepare('SELECT id FROM files WHERE filepath = ?').get(finalDest)
    if (!row) { it.status = 'failed'; it.error = 'Downloaded but could not be indexed (unsupported file type?)'; return }
    it.file_id = row.id
    db.prepare(`UPDATE files SET source_url = ?, uploader_name = COALESCE(?, uploader_name), description = COALESCE(?, description),
      source_post_id = COALESCE(?, source_post_id), fingerprint = COALESCE(?, fingerprint) WHERE id = ?`)
      .run(url, m.uploader ?? null, m.description ?? null, m.source_post_id ?? null, fp?.fingerprint ?? null, row.id)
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
  const { dry_run = false, on_duplicate = 'skip', min_similarity = DEFAULT_MIN_SIMILARITY } = body
  if (typeof dry_run !== 'boolean') throw new HttpError(400, 'dry_run must be a boolean')
  if (!ON_DUPLICATE.includes(on_duplicate)) throw new HttpError(400, `on_duplicate must be one of ${ON_DUPLICATE.join(', ')}`)
  if (typeof min_similarity !== 'number' || min_similarity < 0.5 || min_similarity > 1) throw new HttpError(400, 'min_similarity must be a number between 0.5 and 1')
  const entries = normalizeUrlItems(body)
  const db = getDb()
  const by = actorFromAgent(agent)
  const job = newJob('urls', entries.map((e) => e.url), { dry_run, on_duplicate, min_similarity })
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

  enqueue(job, async () => {
    try { mkdirSync(importMetaDir(), { recursive: true }) } catch {}
    for (const it of job.items) {
      if (it.status !== 'pending') continue
      try { await processUrlItem(job, it, { db, by, agent }) } catch (err) { it.status = 'failed'; it.error = err.message }
    }
  })
  return summarize(job)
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

  const by = actorFromAgent(agent)
  const db = getDb()
  const files = await walk(src)
  const job = newJob('folder', files, { source: src, mode })
  const mediaReal = (await realOrNull(config.mediaDir)) || config.mediaDir

  if (isInside(mediaReal, src)) {
    enqueue(job, async () => {
      job.scan = await runScanAndWait()
      for (const it of job.items) {
        it.status = 'in_place'
        const row = db.prepare('SELECT id FROM files WHERE filepath IN (?, ?)').get(it.input, path.join(config.mediaDir, path.relative(mediaReal, it.input)))
        if (row) it.file_id = row.id
        else { it.status = 'failed'; it.error = 'Not indexed (unreadable or unsupported file)' }
      }
    })
    return summarize(job)
  }

  const destRoot = path.join(config.mediaDir, 'imports', path.basename(src))
  enqueue(job, async () => {
    for (const it of job.items) {
      const dest = path.join(destRoot, path.relative(src, it.input))
      it.status = 'copying'
      try {
        const [s, d] = await Promise.all([fs.stat(it.input), fs.stat(dest).catch(() => null)])
        if (d && d.size === s.size) { it.status = 'duplicate'; it.dest = dest; it.note = 'Already copied (same path and size)'; continue }
        await fs.mkdir(path.dirname(dest), { recursive: true })
        claimUpload(dest, { source: 'import', by, detail: { folder: src } })
        if (mode === 'link') { try { await fs.link(it.input, dest) } catch { await fs.copyFile(it.input, dest) } } else await fs.copyFile(it.input, dest)
        it.status = 'imported'
        it.dest = dest
      } catch (err) { it.status = 'failed'; it.error = err.message }
    }
    job.scan = await runScanAndWait()
    for (const it of job.items) {
      if (it.dest && it.status !== 'failed') {
        const row = db.prepare('SELECT id FROM files WHERE filepath = ?').get(it.dest)
        if (row) it.file_id = row.id
        else if (it.status === 'imported') { it.status = 'failed'; it.error = 'Copied but not indexed' }
      }
    }
  })
  return summarize(job)
}
