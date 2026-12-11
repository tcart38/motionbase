import { spawn } from 'child_process'
import { promises as fs, mkdirSync } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { HttpError } from './errors.js'
import { actorFromAgent } from './history.js'
import { applyImportMeta } from './importMeta.js'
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

function download(url) {
  return new Promise((resolve) => {
    const args = buildYtdlpArgs(url)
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

export function startUrlImport(urls, agent) {
  if (!Array.isArray(urls) || urls.length === 0 || urls.some((u) => typeof u !== 'string')) throw new HttpError(400, 'urls must be a non-empty array of strings')
  if (urls.length > MAX_URLS) throw new HttpError(400, `At most ${MAX_URLS} urls per job`)
  const db = getDb()
  const by = actorFromAgent(agent)
  const job = newJob('urls', [...new Set(urls.map((u) => u.trim()).filter(Boolean))])

  for (const it of job.items) {
    if (!/^https?:\/\//i.test(it.input)) { it.status = 'failed'; it.error = 'Not an http/https URL'; continue }
    const dup = db.prepare('SELECT id FROM files WHERE source_url = ? AND deleted_at IS NULL').get(it.input)
    if (dup) { it.status = 'duplicate'; it.file_id = dup.id; it.note = 'Already imported from this URL' }
  }

  enqueue(job, async () => {
    try { mkdirSync(importMetaDir(), { recursive: true }) } catch {}
    for (const it of job.items) {
      if (it.status !== 'pending') continue
      it.status = 'downloading'
      const before = new Set(await listMediaFiles().catch(() => []))
      const res = await download(it.input)
      if (!res.ok) { it.status = 'failed'; it.error = res.error; continue }
      const existed = res.filepath && before.has(res.filepath)
      try {
        for (const f of await listMediaFiles()) if (!before.has(f)) claimUpload(f, { source: 'import', by, detail: { url: it.input } })
      } catch {}
      await runScanAndWait()
      try { await applyImportMeta(db, importMetaDir()) } catch {}
      const row = res.filepath ? db.prepare('SELECT id, source_url FROM files WHERE filepath = ?').get(res.filepath) : null
      if (!row) { it.status = 'failed'; it.error = 'Downloaded but could not be indexed (unsupported file type?)'; continue }
      it.file_id = row.id
      if (existed || (row.source_url && row.source_url !== it.input)) {
        it.status = 'duplicate'; it.note = 'This video is already in the library'
        if (!row.source_url) db.prepare('UPDATE files SET source_url = ? WHERE id = ?').run(it.input, row.id)
        continue
      }
      db.prepare('UPDATE files SET source_url = ? WHERE id = ?').run(it.input, row.id)
      it.status = 'imported'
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
