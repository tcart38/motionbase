import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { runScanAndWait } from './scanner.js'

const MEDIA_EXT = new Set([
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v', '.wmv', '.flv', '.mxf',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif',
])

const ANSI_RE = /\x1b\[[0-9;]*m/g

// ── Job tracking (in-memory; imports are idempotent so a restart just means re-submitting) ──
const jobs = new Map()
const MAX_JOBS = 50
let queue = Promise.resolve()

function newJob(kind, items) {
  const job = {
    id: randomUUID().slice(0, 8),
    kind,
    status: 'queued', // queued | running | done
    created_at: new Date().toISOString(),
    finished_at: null,
    items: items.map((input) => ({ input, status: 'pending' })),
  }
  jobs.set(job.id, job)
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value)
  return job
}

export function getJob(id) {
  const job = jobs.get(id)
  return job ? summarize(job) : null
}

export function listJobs() {
  return [...jobs.values()].map((j) => ({ ...summarize(j), items: undefined }))
}

function summarize(job) {
  const counts = {}
  for (const it of job.items) counts[it.status] = (counts[it.status] || 0) + 1
  return { ...job, counts }
}

function enqueue(job, worker) {
  queue = queue.then(async () => {
    job.status = 'running'
    try {
      await worker(job)
    } catch (err) {
      for (const it of job.items) {
        if (it.status === 'pending') { it.status = 'failed'; it.error = err.message }
      }
    }
    job.status = 'done'
    job.finished_at = new Date().toISOString()
  })
}

// ── URL import ───────────────────────────────────────────────────────────────

function downloadUrl(url) {
  return new Promise((resolve) => {
    const args = [
      '-m', 'yt_dlp',
      '--output', `${config.mediaDir}/[%(id)s] %(title)s.%(ext)s`,
      '--trim-filenames', '150',
      '--format', 'bestvideo+bestaudio/best',
      '--merge-output-format', 'mp4',
      '--no-playlist',
      '--no-progress',
      '--print', 'after_move:filepath',
      url,
    ]
    const proc = spawn('python3', args)
    let out = ''
    let err = ''
    proc.stdout.on('data', (d) => { out += d })
    proc.stderr.on('data', (d) => { err += d })
    proc.on('error', (e) => resolve({ ok: false, error: `Could not run yt-dlp: ${e.message}` }))
    proc.on('close', (code) => {
      if (code !== 0) {
        const lines = err.replace(ANSI_RE, '').split('\n').filter((l) => l.trim())
        const msg = lines.filter((l) => /error/i.test(l)).pop() || lines.pop() || `yt-dlp exited with code ${code}`
        return resolve({ ok: false, error: msg.trim() })
      }
      const filepath = out.replace(ANSI_RE, '').split('\n').map((l) => l.trim()).filter(Boolean).pop()
      resolve({ ok: true, filepath })
    })
  })
}

export function startUrlImport(urls) {
  const db = getDb()
  const unique = [...new Set(urls.map((u) => u.trim()))]
  const job = newJob('url', unique)

  // Cheap synchronous duplicate check so callers get immediate feedback
  for (const it of job.items) {
    if (!/^https?:\/\//i.test(it.input)) { it.status = 'failed'; it.error = 'Not an http/https URL'; continue }
    const dup = db.prepare('SELECT id FROM files WHERE source_url = ?').get(it.input)
    if (dup) { it.status = 'duplicate'; it.file_id = dup.id }
  }

  enqueue(job, async () => {
    for (const it of job.items) {
      if (it.status !== 'pending') continue
      it.status = 'downloading'
      const res = await downloadUrl(it.input)
      if (!res.ok) { it.status = 'failed'; it.error = res.error; continue }
      it.status = 'indexing'
      await runScanAndWait()
      const row = res.filepath
        ? db.prepare('SELECT id, source_url FROM files WHERE filepath = ?').get(res.filepath)
        : null
      if (!row) { it.status = 'failed'; it.error = 'Downloaded but could not be indexed'; continue }
      if (row.source_url && row.source_url !== it.input) {
        // Same media id reached via a different URL form — already in the library
        it.status = 'duplicate'; it.file_id = row.id; continue
      }
      db.prepare('UPDATE files SET source_url = ? WHERE id = ?').run(it.input, row.id)
      it.status = 'imported'
      it.file_id = row.id
    }
  })
  return summarize(job)
}

// ── Folder import ────────────────────────────────────────────────────────────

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

function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// Copy (or hard-link) media from a folder the server can see into the media dir.
// Skips files that already exist at the destination with the same size.
export async function startFolderImport(folder, { mode = 'copy' } = {}) {
  const src = path.resolve(folder)
  const stat = await fs.stat(src).catch(() => null)
  if (!stat?.isDirectory()) throw new Error(`Not a directory (as seen by the MotionBase server): ${src}`)

  const files = await walk(src)
  const job = newJob('folder', files)

  if (isInside(config.mediaDir, src)) {
    // Already in the library folder: nothing to copy, just index
    enqueue(job, async () => {
      const result = await runScanAndWait()
      for (const it of job.items) it.status = 'in_place'
      job.scan = result
    })
    return summarize(job)
  }

  const destRoot = path.join(config.mediaDir, 'imports', path.basename(src))
  enqueue(job, async () => {
    for (const it of job.items) {
      const rel = path.relative(src, it.input)
      const dest = path.join(destRoot, rel)
      try {
        const [s, d] = await Promise.all([fs.stat(it.input), fs.stat(dest).catch(() => null)])
        if (d && d.size === s.size) { it.status = 'duplicate'; it.dest = dest; continue }
        await fs.mkdir(path.dirname(dest), { recursive: true })
        if (mode === 'link') {
          try { await fs.link(it.input, dest) } catch { await fs.copyFile(it.input, dest) }
        } else {
          await fs.copyFile(it.input, dest)
        }
        it.status = 'copied'
        it.dest = dest
      } catch (err) {
        it.status = 'failed'
        it.error = err.message
      }
    }
    job.scan = await runScanAndWait()
  })
  return summarize(job)
}
