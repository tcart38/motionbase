// Health check and metadata export for agents.
import { promises as fs } from 'fs'
import { execFile } from 'child_process'
import { ytdlpVersion } from './import/ytdlp.js'
import path from 'path'
import { config } from '../config.js'
import { ffmpegAvailable } from './frames.js'
import { recentFailures } from './import/importJobs.js'
import { detectBackend } from './transcribe.js'
import { metadataCsv, metadataJson } from './export/exporter.js'
import { HttpError } from './errors.js'

async function free(dir) {
  try { const s = await fs.statfs(dir); return Number(s.bavail) * Number(s.bsize) } catch { return null }
}

export async function healthCheck(db) {
  const issues = []
  const add = (severity, code, message, count, sample = []) => { if (count) issues.push({ severity, code, message, count, sample }) }
  const rows = (sql, ...a) => db.prepare(sql).all(...a)
  const n = (sql, ...a) => db.prepare(sql).get(...a).n

  const missing = rows('SELECT id, filename FROM files WHERE is_missing = 1 AND deleted_at IS NULL LIMIT 20')
  add('error', 'missing_files', 'Files recorded in the library but gone from disk (moved or deleted outside MotionBase)', n('SELECT COUNT(*) n FROM files WHERE is_missing = 1 AND deleted_at IS NULL'), missing.map((f) => ({ file_id: f.id, filename: f.filename })))
  const failures = recentFailures(20)
  add('warning', 'failed_imports', 'Items that failed in recent import jobs (jobs are kept in memory until restart)', failures.length, failures)
  const noThumb = rows("SELECT id, filename FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND thumbnail_path IS NULL LIMIT 20")
  add('warning', 'no_thumbnail', 'Files without a thumbnail (unreadable or unsupported media?)', n('SELECT COUNT(*) n FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND thumbnail_path IS NULL'), noThumb.map((f) => ({ file_id: f.id, filename: f.filename })))
  const noDur = rows("SELECT id, filename FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND file_type = 'video' AND (duration IS NULL OR duration <= 0) LIMIT 20")
  add('warning', 'no_duration', 'Videos with no readable duration', n("SELECT COUNT(*) n FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND file_type = 'video' AND (duration IS NULL OR duration <= 0)"), noDur.map((f) => ({ file_id: f.id, filename: f.filename })))
  add('warning', 'unreadable_for_duplicates', "Videos whose frames could not be read, so find_duplicates cannot compare them", n("SELECT COUNT(*) n FROM files WHERE fingerprint = 'unreadable' AND deleted_at IS NULL"))
  add('info', 'flagged_for_review', 'Files an agent flagged for a human to look at', n('SELECT COUNT(*) n FROM files WHERE flagged_at IS NOT NULL AND reviewed_at IS NULL AND deleted_at IS NULL'),
    rows('SELECT id, filename, flag_reason FROM files WHERE flagged_at IS NOT NULL AND reviewed_at IS NULL AND deleted_at IS NULL LIMIT 10').map((f) => ({ file_id: f.id, filename: f.filename, reason: f.flag_reason })))
  add('info', 'unused_tags', 'Tags attached to no file', n(`SELECT COUNT(*) n FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE c.is_system = 0 AND NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.tag_id = t.id)`),
    rows(`SELECT c.name AS category, t.name FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE c.is_system = 0 AND NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.tag_id = t.id) LIMIT 20`))
  add('info', 'empty_folders', 'Folders with no files and no subfolders', n('SELECT COUNT(*) n FROM folders f WHERE NOT EXISTS (SELECT 1 FROM files x WHERE x.folder_id = f.id) AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent_id = f.id)'))
  add('info', 'in_trash', 'Files in the Trash (restore from the Trash or purge in the web UI)', n('SELECT COUNT(*) n FROM files WHERE deleted_at IS NOT NULL AND is_missing = 0'))

  const [ffmpeg, ytdlp, transcription, mediaFree, dataFree] = await Promise.all([ffmpegAvailable(), ytdlpVersion(), detectBackend(), free(config.mediaDir), free(config.dataDir)])
  if (!ffmpeg) add('error', 'no_ffmpeg', 'ffmpeg is not available: frames, thumbnails and duplicate detection will not work', 1)
  if (!ytdlp) add('warning', 'no_ytdlp', 'yt-dlp is not available: URL imports will fail', 1)
  for (const [name, bytes] of [['media', mediaFree], ['data', dataFree]]) if (bytes != null && bytes < 1024 ** 3) add('warning', `low_disk_${name}`, `Less than 1 GB free for the ${name} folder`, 1)

  const counts = db.prepare(`SELECT COUNT(*) AS files,
    SUM(deleted_at IS NULL AND is_missing = 0) AS live,
    SUM(deleted_at IS NULL AND is_missing = 0 AND fingerprint IS NOT NULL AND fingerprint != 'unreadable') AS fingerprinted FROM files`).get()
  const errors = issues.filter((i) => i.severity === 'error').length, warnings = issues.filter((i) => i.severity === 'warning').length
  return {
    ok: errors === 0 && warnings === 0, errors, warnings, issues,
    tools: { ffmpeg, yt_dlp: ytdlp, transcription: transcription || null },
    disk: { media_free_bytes: mediaFree, data_free_bytes: dataFree },
    counts: { total_records: counts.files, live: counts.live ?? 0, fingerprinted: counts.fingerprinted ?? 0 },
  }
}

const MAX_INLINE = 4 * 1024 * 1024

// Metadata export (tags, notes, folders, source details; never the database or tokens). Returned inline up to 4 MB,
// or with save: true written to EXPORT_DIR on the server (path returned).
export async function exportMetadata(db, { format = 'json', include_trash = false, save = false } = {}) {
  if (!['json', 'csv'].includes(format)) throw new HttpError(400, 'format must be json or csv')
  const gen = format === 'csv' ? metadataCsv(db, { includeTrash: !!include_trash }) : metadataJson(db, { includeTrash: !!include_trash })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
  if (save) {
    await fs.mkdir(config.exportDir, { recursive: true })
    const file = path.join(config.exportDir, `metadata-${stamp}.${format}`)
    const fh = await fs.open(file, 'w')
    let bytes = 0
    try { for await (const chunk of gen) { await fh.write(chunk); bytes += Buffer.byteLength(chunk) } } finally { await fh.close() }
    return { saved: true, path: file, bytes, format }
  }
  let out = '', bytes = 0
  for await (const chunk of gen) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > MAX_INLINE) throw new HttpError(413, 'The export is larger than 4 MB. Repeat with save: true to write it to the server\'s export folder.')
    out += chunk
  }
  return { saved: false, bytes, format, content: out }
}

// Daily yt-dlp upgrade (the image ships the version from build time; sites break it within weeks). Runs in the
// background, never blocks startup, and tries at most once per DAY_MS even across restarts (last attempt kept in
// the settings table). `run` is injectable for tests.
const DAY_MS = 24 * 60 * 60 * 1000
const pipUpgrade = () => new Promise((resolve, reject) => {
  execFile('pip3', ['install', '-U', '--no-cache-dir', '--break-system-packages', 'yt-dlp'], { timeout: 5 * 60_000 }, (err, stdout, stderr) => {
    if (err) reject(new Error((String(stderr).trim().split('\n').at(-1)) || err.message))
    else resolve()
  })
})

export async function updateYtdlpIfDue(db, { run = pipUpgrade, now = Date.now(), log = console } = {}) {
  const last = Number(db.prepare("SELECT value FROM settings WHERE key = 'ytdlp_update_attempt'").get()?.value) || 0
  if (now - last < DAY_MS) return 'skipped'
  db.prepare("INSERT INTO settings (key, value) VALUES ('ytdlp_update_attempt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(now))
  try {
    await run()
    log.log('yt-dlp: upgrade check finished')
    return 'updated'
  } catch (err) {
    log.error(`yt-dlp: upgrade failed: ${err.message}`)
    return 'failed'
  }
}
