import { deliver } from '../services/catalog/catalog.js'
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { verifyDownload, mimeFor } from '../services/downloadLinks.js'
import { sendFile } from '../services/rangeStream.js'

// GET /dl/:id/:filename?exp=...&sig=... : original file via a signed, expiring link (no login or token header,
// so a plain HTTP client or another service can fetch it). Range requests are supported.
const router = Router()
router.get('/catalog/:lease/:filename', (req,res) => deliver(getDb(),req,res))

router.get('/:id/:filename?', (req, res) => {
  const db = getDb()
  const id = Number(req.params.id)
  const state = Number.isInteger(id) ? verifyDownload(db, id, req.query.exp, req.query.sig) : 'invalid'
  if (state === 'expired') return res.status(410).json({ error: 'This download link has expired. Request a new one (motionbase_get_file with include url).' })
  if (state !== 'ok') return res.status(403).json({ error: 'Invalid download link' })

  const file = db.prepare('SELECT filepath, filename, file_size, file_mtime_ms FROM files WHERE id = ? AND deleted_at IS NULL AND is_missing = 0').get(id)
  if (!file) return res.status(404).json({ error: 'Not found' })
  const ok = sendFile(req, res, file.filepath, {
    expected: file,
    contentType: mimeFor(file.filepath),
    headers: {
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `inline; filename="${String(file.filename).replace(/[^\x20-\x7e]|["\\]/g, '_')}"`,
    },
  })
  if (!ok) res.status(404).json({ error: 'File not found on disk' })
})

export default router
