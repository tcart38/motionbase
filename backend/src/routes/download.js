import { Router } from 'express'
import { createReadStream, statSync } from 'fs'
import { getDb } from '../db/index.js'
import { verifyDownload, mimeFor } from '../services/downloadLinks.js'

// GET /dl/:id/:filename?exp=...&sig=... : original file via a signed, expiring link (no login or token header,
// so a plain HTTP client or another service can fetch it). Range requests are supported.
const router = Router()

router.get('/:id/:filename?', (req, res) => {
  const db = getDb()
  const id = Number(req.params.id)
  const state = Number.isInteger(id) ? verifyDownload(db, id, req.query.exp, req.query.sig) : 'invalid'
  if (state === 'expired') return res.status(410).json({ error: 'This download link has expired. Request a new one (motionbase_get_file_url).' })
  if (state !== 'ok') return res.status(403).json({ error: 'Invalid download link' })

  const file = db.prepare('SELECT filepath, filename FROM files WHERE id = ? AND deleted_at IS NULL AND is_missing = 0').get(id)
  if (!file) return res.status(404).json({ error: 'Not found' })
  let stat
  try { stat = statSync(file.filepath) } catch { return res.status(404).json({ error: 'File not found on disk' }) }

  const total = stat.size
  const headers = {
    'Content-Type': mimeFor(file.filepath),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `inline; filename="${String(file.filename).replace(/[^\x20-\x7e]|["\\]/g, '_')}"`,
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : Math.max(0, total - parseInt(m[2], 10))
    let end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1
    if (start > end || start >= total) return res.status(416).set('Content-Range', `bytes */${total}`).end()
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 })
    return createReadStream(file.filepath, { start, end }).pipe(res)
  }
  res.writeHead(200, { ...headers, 'Content-Length': total })
  createReadStream(file.filepath).pipe(res)
})

export default router
