import { promises as fs, rmSync } from 'fs'
import path from 'path'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { recordEvent } from './history.js'
import { autoDraft } from './catalog/catalog.js'
import { probeVideo, probeImage, generateThumbnail } from './ffprobe.js'

const VIDEO_EXT = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v', '.wmv', '.flv', '.mxf'])
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif'])

const SCAN_CONCURRENCY = 3

// Runs fn over items with at most n in flight.
async function pool(items, n, fn) {
  const queue = items[Symbol.iterator]()
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (const item of queue) await fn(item)
  }))
}

export function mediaType(filename) {
  const ext = path.extname(filename).toLowerCase()
  return VIDEO_EXT.has(ext) ? 'video' : IMAGE_EXT.has(ext) ? 'image' : null
}

let activeScan = null
let lastScanResult = null

export function getScanState() {
  return { isScanning: !!activeScan, lastScanResult }
}

// Queue a scan behind any in progress. With `publish`, no full walk: publish(index) puts files into the media
// folder and calls index(filepath, claim) for each, under the same lock, so a full scan never sees a partial
// copy or claims an import before it is attributed.
export function runScanAndWait(publish) {
  const next = (activeScan || Promise.resolve()).catch(() => {}).then(async () => {
    const result = await scan(publish)
    try { autoDraft(getDb(), config.catalogAutoDraftMin) } catch (err) { console.error('Catalog auto draft:', err.message) }
    return result
  }).finally(() => {
    if (activeScan === next) activeScan = null
  })
  activeScan = next
  return next
}

export async function runScan() {
  if (activeScan) return { skipped: true, reason: 'Scan already in progress' }
  return runScanAndWait()
}

async function scan(publish) {
  const result = { added: 0, missing: 0, restored: 0, updated: 0, errors: [] }

  {
    await fs.mkdir(config.thumbnailsDir, { recursive: true })

    const db = getDb()

    if (publish) {
      await publish(async (filepath, claim) => {
        const type = mediaType(filepath)
        if (!type) throw new Error('Not indexed (unsupported file type)')
        let size = null, mtimeMs = null
        try { const st = await fs.stat(filepath); size = st.size; mtimeMs = Math.floor(st.mtimeMs) } catch { /* fingerprint unknown */ }
        const info = { filepath, filename: path.basename(filepath), file_type: type, size, mtimeMs }
        const row = db.prepare('SELECT id, file_type, duration, file_size, file_mtime_ms, is_missing FROM files WHERE filepath = ?').get(filepath)
        if (!row) { const id = await processFile(db, info, claim); result.added++; return id }
        if (row.is_missing) { db.prepare('UPDATE files SET is_missing = 0 WHERE id = ?').run(row.id); result.restored++ }
        await refreshIfChanged(db, row, info, result)
        return row.id
      })
      return result
    }

    const dbFiles = db.prepare('SELECT id, filepath, file_type, duration, file_size, file_mtime_ms FROM files WHERE is_missing = 0').all()
    const dbMap = new Map(dbFiles.map((f) => [f.filepath, f]))

    // Files flagged missing that are back on disk: restore instead of re-inserting (UNIQUE filepath would fail)
    const missingMap = new Map(db.prepare('SELECT id, filepath, file_type, duration, file_size, file_mtime_ms FROM files WHERE is_missing = 1').all().map((f) => [f.filepath, f]))

    // If the media root (or a mount under it) can't be read, an empty walk means "unknown", not "everything was deleted".
    let walk
    try {
      walk = await walkDirectory(config.mediaDir)
    } catch (err) {
      result.aborted = true
      result.errors.push({ file: config.mediaDir, error: `Media folder is not readable (${err.code || err.message}); scan aborted, nothing was changed` })
      lastScanResult = { ...result, scannedAt: new Date().toISOString() }
      return result
    }
    const diskFiles = walk.files
    const diskSet = new Set(diskFiles.map((f) => f.filepath))
    for (const f of walk.failedDirs) result.errors.push({ file: f.dir, error: `Folder could not be read (${f.error}); files under it were left as they are` })
    const underFailed = (fp) => walk.failedDirs.some((f) => fp.startsWith(f.dir + path.sep))

    // Mark disappeared files as missing, except under folders we could not read
    db.transaction(() => {
      for (const [filepath, row] of dbMap) {
        if (!diskSet.has(filepath) && !underFailed(filepath)) {
          db.prepare('UPDATE files SET is_missing = 1 WHERE id = ?').run(row.id)
          result.missing++
        }
      }
      for (const fileInfo of diskFiles) {
        const gone = !dbMap.has(fileInfo.filepath) && missingMap.get(fileInfo.filepath)
        if (gone) {
          db.prepare('UPDATE files SET is_missing = 0 WHERE id = ?').run(gone.id)
          result.restored++
        }
      }
    })()

    // Process new, restored and replaced files, a few at a time
    await pool(diskFiles, SCAN_CONCURRENCY, async (fileInfo) => {
      const known = dbMap.get(fileInfo.filepath) || missingMap.get(fileInfo.filepath)
      if (known) {
        // A video with no duration is a stub left by a crash mid-probe: fill it in again.
        if (known.file_type === 'video' && known.duration == null) {
          try { if (await fillMetadata(db, known.id, fileInfo)) result.updated++ } catch (err) { result.errors.push({ file: fileInfo.filename, error: err.message }) }
        } else await refreshIfChanged(db, known, fileInfo, result)
        return
      }
      try {
        await processFile(db, fileInfo)
        result.added++
      } catch (err) {
        result.errors.push({ file: fileInfo.filename, error: err.message })
      }
    })

    // Backfill file_size for rows that predate the column (or whose stat failed before)
    const missingSize = db.prepare('SELECT id, filepath FROM files WHERE file_size IS NULL AND is_missing = 0').all()
    const sizes = []
    for (const row of missingSize) {
      try { sizes.push([(await fs.stat(row.filepath)).size, row.id]) } catch { /* leave null; will retry next scan */ }
    }
    const setSize = db.prepare('UPDATE files SET file_size = ? WHERE id = ?')
    db.transaction(() => { for (const s of sizes) setSize.run(...s) })()

    lastScanResult = { ...result, scannedAt: new Date().toISOString() }
    return result
  }
}

// Returns { files, failedDirs }. Throws if the root itself can't be read. Unreadable subfolders are reported
// in failedDirs so the scan never treats their contents as deleted.
async function walkDirectory(dir) {
  const files = []
  const failedDirs = []

  async function recurse(current, isRoot) {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (err) {
      if (isRoot) throw err
      failedDirs.push({ dir: current, error: err.code || err.message })
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await recurse(full, false)
      } else if (entry.isFile()) {
        const file_type = mediaType(entry.name)
        if (!file_type) continue
        let size = null, mtimeMs = null
        try { const st = await fs.stat(full); size = st.size; mtimeMs = Math.floor(st.mtimeMs) } catch { /* fingerprint unknown */ }
        files.push({ filepath: full, filename: entry.name, file_type, size, mtimeMs })
      }
    }
  }

  await recurse(dir, true)
  return { files, failedDirs }
}

// Compare the file's size/mtime to what the last scan recorded. First sight of an existing row (no mtime yet)
// just records the fingerprint; a real change re-probes, rebuilds the thumbnail, bumps media_rev and drops
// cached derivatives (transcript, extracted frames).
async function refreshIfChanged(db, row, fileInfo, result) {
  if (fileInfo.mtimeMs == null) return
  const sizeChanged = row.file_size != null && fileInfo.size != null && row.file_size !== fileInfo.size
  const mtimeChanged = row.file_mtime_ms != null && row.file_mtime_ms !== fileInfo.mtimeMs
  if (!sizeChanged && !mtimeChanged) {
    if (row.file_mtime_ms == null) db.prepare('UPDATE files SET file_mtime_ms = ?, file_size = COALESCE(file_size, ?) WHERE id = ?').run(fileInfo.mtimeMs, fileInfo.size, row.id)
    return
  }
  try {
    let meta = {}
    try {
      meta = fileInfo.file_type === 'video' ? await probeVideo(fileInfo.filepath) : await probeImage(fileInfo.filepath)
    } catch { /* leave nulls */ }
    let thumbnailPath = null
    try {
      const outPath = path.join(config.thumbnailsDir, `${row.id}.jpg`)
      await generateThumbnail(fileInfo.filepath, fileInfo.file_type, outPath, meta.duration)
      thumbnailPath = outPath
    } catch { /* leave null */ }
    const aspectRatio = detectAspectRatio(meta.width, meta.height)
    db.transaction(() => {
      db.prepare(`
        UPDATE files SET duration = ?, width = ?, height = ?, fps = ?, aspect_ratio = ?, thumbnail_path = ?,
          file_size = ?, file_mtime_ms = ?, media_rev = media_rev + 1 WHERE id = ?
      `).run(meta.duration ?? null, meta.width ?? null, meta.height ?? null, meta.fps ?? null, aspectRatio, thumbnailPath, fileInfo.size, fileInfo.mtimeMs, row.id)
      db.prepare('UPDATE files SET fingerprint = NULL WHERE id = ?').run(row.id)
      db.prepare('DELETE FROM transcripts WHERE file_id = ?').run(row.id)
      db.prepare(`DELETE FROM file_tags WHERE file_id = ? AND source = 'system' AND tag_id IN
        (SELECT t.id FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE c.name = 'Aspect Ratio')`).run(row.id)
      if (aspectRatio) applyAspectRatioTag(db, row.id, aspectRatio)
      recordEvent(db, row.id, { user_id: null, token_id: null, label: 'Library scan' }, 'file_replaced', { filename: fileInfo.filename })
    })()
    try { rmSync(path.join(config.framesDir, String(row.id)), { recursive: true, force: true }) } catch { /* best effort */ }
    result.updated++
  } catch (err) {
    result.errors.push({ file: fileInfo.filename, error: err.message })
  }
}

async function processFile(db, fileInfo, claim) {
  // Insert stub row to get the ID
  const { lastInsertRowid: id } = db.prepare(
    `INSERT INTO files (filepath, filename, file_type) VALUES (?, ?, ?)`
  ).run(fileInfo.filepath, fileInfo.filename, fileInfo.file_type)

  // Who added it: a registered upload/import, otherwise the library scan.
  const source = claim?.source || 'scan'
  db.prepare('UPDATE files SET uploaded_by = ?, upload_source = ? WHERE id = ?').run(claim?.by?.user_id ?? null, source, id)
  recordEvent(db, Number(id), claim?.by ?? { user_id: null, token_id: null, label: 'Library scan' }, 'uploaded', {
    filename: fileInfo.filename, source, ...(claim?.detail || {}),
  })

  await fillMetadata(db, id, fileInfo)
  return Number(id)
}

// Probe, thumbnail and record size/fingerprint for a row (also used to finish stub rows left by a crash).
async function fillMetadata(db, id, fileInfo) {
  let meta = {}
  try {
    meta = fileInfo.file_type === 'video'
      ? await probeVideo(fileInfo.filepath)
      : await probeImage(fileInfo.filepath)
  } catch { /* leave nulls */ }

  let thumbnailPath = null
  try {
    const outPath = path.join(config.thumbnailsDir, `${id}.jpg`)
    await generateThumbnail(fileInfo.filepath, fileInfo.file_type, outPath, meta.duration)
    thumbnailPath = outPath
  } catch { /* leave null */ }

  const aspectRatio = detectAspectRatio(meta.width, meta.height)

  db.transaction(() => {
    db.prepare(`
      UPDATE files
      SET duration = ?, width = ?, height = ?, fps = ?,
          aspect_ratio = ?, thumbnail_path = ?, file_size = ?, file_mtime_ms = ?
      WHERE id = ?
    `).run(meta.duration ?? null, meta.width ?? null, meta.height ?? null,
           meta.fps ?? null, aspectRatio, thumbnailPath, fileInfo.size ?? null, fileInfo.mtimeMs ?? null, id)
    if (aspectRatio) applyAspectRatioTag(db, id, aspectRatio)
  })()
  return meta.duration != null
}

function detectAspectRatio(w, h) {
  if (!w || !h) return null
  const r = w / h
  const buckets = [
    { name: '16:9', r: 16 / 9 },
    { name: '1:1', r: 1 },
    { name: '4:5', r: 4 / 5 },
    { name: '9:16', r: 9 / 16 },
  ]
  return buckets.reduce((best, b) =>
    Math.abs(r - b.r) < Math.abs(r - best.r) ? b : best
  ).name
}

function applyAspectRatioTag(db, fileId, ratioName) {
  const cat = db.prepare("SELECT id FROM tag_categories WHERE name = 'Aspect Ratio'").get()
  if (!cat) return
  const tag = db.prepare('SELECT id FROM tags WHERE category_id = ? AND name = ?').get(cat.id, ratioName)
  if (!tag) return
  db.prepare("INSERT OR IGNORE INTO file_tags (file_id, tag_id, source) VALUES (?, ?, 'system')").run(fileId, tag.id)
}
