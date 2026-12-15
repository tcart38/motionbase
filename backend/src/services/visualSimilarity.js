import { ffmpegRaw } from './frames.js'
import { HttpError } from './errors.js'

// A local descriptor of composition, palette, and change across adjacent frames.
// Three short windows keep decoding bounded even on long sources.
const width = 12,
  height = 8,
  pixels = width * height,
  stride = pixels * 3
export function describe(windows) {
  const layout = Array(6 * 3).fill(0),
    colors = Array(64).fill(0),
    motion = Array(6).fill(0)
  let frames = 0,
    pairs = 0
  for (const raw of windows) {
    for (let offset = 0; offset + stride <= raw.length; offset += stride) {
      frames++
      if (offset) pairs++
      for (let p = 0; p < pixels; p++) {
        const tile = Math.floor((p % width) / 4) + 3 * Math.floor(p / 48)
        const pos = offset + 3 * p
        colors[(raw[pos] >> 6) * 16 + (raw[pos + 1] >> 6) * 4 + (raw[pos + 2] >> 6)]++
        for (let c = 0; c < 3; c++) {
          layout[tile * 3 + c] += raw[pos + c]
          if (offset) motion[tile] += Math.abs(raw[pos + c] - raw[pos + c - stride])
        }
      }
    }
  }
  if (!frames) throw new Error('No frames')
  return {
    layout: layout.map((x) => x / (frames * 16 * 255)),
    colors: colors.map((x) => x / (frames * pixels)),
    motion: motion.map((x) => Math.sqrt(x / (Math.max(1, pairs) * 48 * 255))),
  }
}
const delta = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0)
export function distance(a, b, mode) {
  const look = delta(a.layout, b.layout) / 18 + delta(a.colors, b.colors) / 4
  const motion = delta(a.motion, b.motion) / 6
  return mode === 'motion' ? motion : look
}
const running = new Map()
async function indexFile(db, file) {
  if (running.has(file.id)) return running.get(file.id)
  const job = (async () => {
    const samples = []
    for (const fraction of file.duration > 3 ? [0.1, 0.45, 0.8] : [0]) {
      const sec = Math.min(Math.max(0, file.duration - 1.5), fraction * file.duration || 0)
      samples.push(
        await ffmpegRaw([
          '-ss',
          String(sec),
          '-i',
          file.filepath,
          '-t',
          '1.5',
          '-an',
          '-vf',
          'fps=6,scale=12:8:flags=area,format=rgb24',
          '-f',
          'rawvideo',
          '-',
        ]),
      )
    }
    return describe(samples)
  })()
    .catch(() => null)
    .then((features) => {
      if (db.open)
        db.prepare(
          'INSERT OR REPLACE INTO visual_features(file_id,revision,features) SELECT id,media_rev,? FROM files WHERE id=? AND media_rev=?',
        ).run(features ? JSON.stringify(features) : null, file.id, file.media_rev)
    })
    .finally(() => running.delete(file.id))
  running.set(file.id, job)
  return job
}

// The client requests the next small chunk only while the comparison is open.
export async function similar(db, id, mode) {
  if (!['look', 'motion'].includes(mode)) throw new HttpError(400, 'Choose look or motion')
  const eligible = "f.file_type='video' AND f.deleted_at IS NULL AND f.is_missing=0"
  if (!db.prepare('SELECT 1 FROM files f WHERE f.id=? AND ' + eligible).get(id))
    throw new HttpError(404, 'Video unavailable')
  const from = `FROM files f LEFT JOIN visual_features v ON f.id=v.file_id AND f.media_rev=v.revision WHERE ${eligible}`
  const batch = db
    .prepare(
      `SELECT f.id,f.duration,f.filepath,f.media_rev ${from} AND v.file_id IS NULL ORDER BY f.id=? DESC,f.id LIMIT 4`,
    )
    .all(id)
  for (const file of batch) await indexFile(db, file)
  const rows = db.prepare(`SELECT f.id,f.filename,f.thumbnail_path,v.file_id,v.features ${from}`).all()
  const target = rows.find((r) => r.id === id)?.features
  if (!target) throw new HttpError(422, 'Could not decode the source video')
  const source = JSON.parse(target)
  const matches = rows
    .filter((r) => r.id !== id && r.features)
    .map(({ id, filename, thumbnail_path, features }) => ({
      id,
      filename,
      thumbnail_path,
      distance: distance(source, JSON.parse(features), mode),
    }))
    .sort((a, b) => a.distance - b.distance || a.id - b.id)
    .slice(0, 8)
  return {
    matches,
    total: rows.length,
    pending: rows.filter((r) => !r.file_id).length,
    skipped: rows.filter((r) => r.file_id && !r.features).length,
  }
}
