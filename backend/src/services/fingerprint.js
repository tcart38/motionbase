// Content fingerprints for finding the same video twice (re-downloads, re-encodes, other resolutions).
// A fingerprint is a perceptual "difference hash" of a few evenly spaced frames: each frame is scaled to 9x8
// grey pixels and every pixel is compared with its right neighbour (64 bits = 16 hex chars per frame). Frames
// that are blank (fades, black intros) carry no information and are stored as '-' x16 and ignored when comparing.
// Two files match when their durations are close and the frames that can be compared are mostly the same.
import { promises as fs } from 'fs'
import { ffmpegRaw } from './frames.js'
import { probeVideo } from './ffprobe.js'

export const FP_FRAMES = 5
const FRAC = [0.1, 0.3, 0.5, 0.7, 0.9]
const W = 9, H = 8
const BLANK = '-'.repeat(16)
const UNREADABLE = 'unreadable'
const usable = (fp) => !!fp && fp.length % 16 === 0
// similarity at/above which two files are reported as the same content
export const DEFAULT_MIN_SIMILARITY = 0.9
// at/above this the match is effectively a re-encode of the same footage
export const IDENTICAL_SIMILARITY = 0.97

export function frameHash(pixels) {
  if (pixels.length < W * H) return null
  let min = 255, max = 0
  for (let i = 0; i < W * H; i++) { if (pixels[i] < min) min = pixels[i]; if (pixels[i] > max) max = pixels[i] }
  if (max - min < 12) return BLANK
  let bits = 0n
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) bits = (bits << 1n) | (pixels[y * W + x] > pixels[y * W + x + 1] ? 1n : 0n)
  return bits.toString(16).padStart(16, '0')
}

async function frameAt(filepath, time) {
  const out = await ffmpegRaw(['-ss', String(time), '-i', filepath, '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-'])
  return frameHash(out)
}

// Fingerprint of a media file on disk. `duration` may be null (it is probed). Returns { fingerprint, duration, size }.
export async function fingerprintFile(filepath, { duration = null, fileType = 'video' } = {}) {
  const size = (await fs.stat(filepath)).size
  let dur = duration
  if (fileType === 'video' && !(dur > 0)) dur = (await probeVideo(filepath).catch(() => ({}))).duration ?? null
  const times = fileType === 'image' || !(dur > 0) ? [0] : FRAC.map((f) => +Math.max(0, Math.min(dur - 0.05, dur * f)).toFixed(3))
  const hashes = []
  for (const t of times) hashes.push((await frameAt(filepath, t)) ?? (t > 0 ? await frameAt(filepath, 0) : null) ?? BLANK)
  return { fingerprint: hashes.join(''), duration: dur, size }
}

const POP = Array.from({ length: 16 }, (_, i) => i.toString(2).split('1').length - 1)
const popcount = (hex) => { let n = 0; for (const c of hex) n += POP[parseInt(c, 16)]; return n }
const xorHex = (a, b) => (BigInt('0x' + a) ^ BigInt('0x' + b)).toString(16).padStart(16, '0')

// 0..1, or null when there is nothing comparable (no frame is informative in both).
export function similarity(fa, fb) {
  if (!fa || !fb) return null
  const n = Math.min(fa.length, fb.length) / 16
  let sum = 0, used = 0
  for (let i = 0; i < n; i++) {
    const a = fa.slice(i * 16, i * 16 + 16), b = fb.slice(i * 16, i * 16 + 16)
    if (a === BLANK || b === BLANK) continue
    sum += 1 - popcount(xorHex(a, b)) / 64
    used++
  }
  return used ? +(sum / used).toFixed(4) : null
}

// How far two durations may differ and still be "the same video": 1 s or 3 %, whichever is larger.
export const durationTolerance = (d, rel = 0.03, floor = 1) => Math.max(floor, (d || 0) * rel)
export const durationClose = (a, b, rel, floor) => a == null || b == null || Math.abs(a - b) <= durationTolerance(Math.max(a, b), rel, floor)

// Make sure these file rows have a stored fingerprint; computes at most `budget` of the missing ones (failures are
// remembered for this process only). Returns { done, failed, remaining } counts.
export async function ensureFingerprints(db, rows, { budget = 50, concurrency = 2 } = {}) {
  const todo = rows.filter((r) => !r.fingerprint)
  const batch = todo.slice(0, budget)
  let done = 0, failed = 0
  // Only write if the media was not replaced while the fingerprint was being computed.
  const upd = db.prepare('UPDATE files SET fingerprint = ? WHERE id = ? AND media_rev = ?')
  for (let i = 0; i < batch.length; i += concurrency) {
    await Promise.all(batch.slice(i, i + concurrency).map(async (r) => {
      try {
        const fp = await fingerprintFile(r.filepath, { duration: r.duration, fileType: r.file_type })
        if (upd.run(fp.fingerprint, r.id, r.media_rev).changes) { r.fingerprint = fp.fingerprint; done++ }
      } catch (err) {
        if (err.status === 503) throw err // ffmpeg missing: do not poison the cache
        // remembered so an unreadable file does not eat the budget on every call
        if (upd.run(UNREADABLE, r.id, r.media_rev).changes) { r.fingerprint = UNREADABLE; failed++ }
      }
    }))
  }
  return { done, failed, remaining: todo.length - batch.length }
}

// Library videos that could match a probe, nearest duration first. `window` = { rel, floor }.
function candidateRows(db, { duration, excludeId = null, window }) {
  const rows = db.prepare(`
    SELECT id, filepath, filename, file_type, duration, file_size, fingerprint, source_url, group_id, media_rev
    FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND file_type = 'video' ${excludeId ? 'AND id != ?' : ''}
  `).all(...(excludeId ? [excludeId] : []))
  return rows
    .filter((r) => duration == null || r.duration == null || durationClose(duration, r.duration, window.rel, window.floor))
    .sort((a, b) => Math.abs((a.duration ?? 0) - (duration ?? 0)) - Math.abs((b.duration ?? 0) - (duration ?? 0)))
}

/**
 * Nearest library videos to a probe { fingerprint, duration, size }. Candidates are limited to similar durations
 * (strict by default; widen with `window` to catch trimmed cuts), unfingerprinted ones are fingerprinted on demand
 * up to `budget`. Returns { matches: [{ file_id, ..., similarity }], complete } sorted by similarity.
 */
export async function findMatches(db, probe, { minSimilarity = 0, limit = 5, budget = 50, excludeId = null, window = { rel: 0.03, floor: 1 } } = {}) {
  const rows = candidateRows(db, { duration: probe.duration, excludeId, window })
  const prep = await ensureFingerprints(db, rows, { budget })
  const matches = []
  for (const r of rows) {
    if (!usable(r.fingerprint)) continue
    const sim = similarity(probe.fingerprint, r.fingerprint)
    // nothing to compare visually: fall back to identical duration and size
    const sameSize = probe.size != null && r.file_size === probe.size
    const s = sim ?? (sameSize && durationClose(probe.duration, r.duration, 0, 0.05) ? 1 : null)
    if (s == null || s < minSimilarity) continue
    matches.push({
      file_id: r.id, filename: r.filename, similarity: s, duration: r.duration,
      duration_diff: probe.duration != null && r.duration != null ? +(r.duration - probe.duration).toFixed(2) : null,
      file_size: r.file_size, same_size: sameSize, source_url: r.source_url ?? null,
    })
  }
  matches.sort((a, b) => b.similarity - a.similarity || Math.abs(a.duration_diff ?? 0) - Math.abs(b.duration_diff ?? 0))
  return { matches: matches.slice(0, limit), complete: prep.remaining === 0, unfingerprinted: prep.remaining, failed: prep.failed }
}

// Groups of library videos that are the same content. Union-find over pairs whose durations are close and whose
// fingerprints are >= minSimilarity. Fingerprints are computed lazily (at most `budget` per call).
export async function findDuplicateGroups(db, { folderIds = null, minSimilarity = DEFAULT_MIN_SIMILARITY, budget = 50 } = {}) {
  let rows = db.prepare(`
    SELECT f.id, f.filepath, f.filename, f.file_type, f.duration, f.file_size, f.fingerprint, f.source_url, f.date_added, f.notes, f.group_id, f.media_rev,
      (SELECT COUNT(*) FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id
        WHERE ft.file_id = f.id AND c.is_system = 0) AS tag_count
    FROM files f WHERE f.is_missing = 0 AND f.deleted_at IS NULL AND f.file_type = 'video'
    ${folderIds ? `AND f.folder_id IN (${folderIds.map(() => '?').join(',') || 'NULL'})` : ''}
    ORDER BY f.duration, f.id
  `).all(...(folderIds || []))
  const prep = await ensureFingerprints(db, rows, { budget })
  const ready = rows.filter((r) => usable(r.fingerprint))

  const parent = new Map(ready.map((r) => [r.id, r.id]))
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) } return x }
  const minOf = new Map(ready.map((r) => [r.id, 1])) // lowest pair similarity per group root
  let compared = 0
  for (let i = 0; i < ready.length; i++) {
    for (let j = i + 1; j < ready.length; j++) {
      const a = ready[i], b = ready[j]
      if (a.duration != null && b.duration != null && b.duration - a.duration > durationTolerance(b.duration)) break // sorted by duration
      if (!durationClose(a.duration, b.duration)) continue
      if (++compared % 20000 === 0) await new Promise((r) => setImmediate(r)) // let other requests run
      const sim = similarity(a.fingerprint, b.fingerprint) ?? (a.file_size && a.file_size === b.file_size ? 1 : null)
      if (sim == null || sim < minSimilarity) continue
      const ra = find(a.id), rb = find(b.id)
      const low = Math.min(sim, minOf.get(ra), minOf.get(rb))
      parent.set(ra, rb)
      minOf.set(rb, low)
    }
  }
  const byRoot = new Map()
  for (const r of ready) { const k = find(r.id); if (!byRoot.has(k)) byRoot.set(k, []); byRoot.get(k).push(r) }
  const groups = [...byRoot.values()].filter((g) => g.length > 1).map((g) => {
    const minSim = minOf.get(find(g[0].id))
    // keeper: the most curated copy (most tags, has notes), then the oldest
    const keeper = [...g].sort((a, b) => b.tag_count - a.tag_count || (b.notes ? 1 : 0) - (a.notes ? 1 : 0) || a.id - b.id)[0]
    return {
      match: minSim >= IDENTICAL_SIMILARITY && g.every((r) => r.file_size === g[0].file_size) ? 'identical' : minSim >= IDENTICAL_SIMILARITY ? 'same_footage' : 'similar',
      min_similarity: minSim,
      suggested_keeper: keeper.id,
      files: g.sort((a, b) => a.id - b.id).map((r) => ({
        file_id: r.id, filename: r.filename, duration: r.duration, file_size: r.file_size, date_added: r.date_added,
        source_url: r.source_url ?? null, tag_count: r.tag_count, has_notes: !!r.notes, group_id: r.group_id ?? null,
      })),
    }
  }).sort((a, b) => b.min_similarity - a.min_similarity || a.files[0].file_id - b.files[0].file_id)
  return {
    groups, videos_scanned: rows.length, fingerprinted_now: prep.done, fingerprint_failures: prep.failed,
    pending_fingerprints: prep.remaining, complete: prep.remaining === 0,
  }
}
