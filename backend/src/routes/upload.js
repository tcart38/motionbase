import { Router } from 'express'
import multer from 'multer'
import path from 'path'
import { promises as fs } from 'fs'
import { config } from '../config.js'
import { runScanAndWait, mediaType } from '../services/scanner.js'
import { placeFile } from '../services/import/folderImport.js'
import { actorFromReq } from '../services/history.js'

const ALLOWED_MIMES = new Set([
  'video/mp4', 'video/quicktime', 'video/x-msvideo', 'video/x-matroska',
  'video/webm', 'video/x-m4v', 'video/x-ms-wmv', 'video/x-flv', 'video/mxf',
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff',
])

const router = Router()

router.post('/', (req, res, next) => {
  // Multer's random, extensionless staging name stays invisible to library scans.
  const upload = multer({
    storage: multer.diskStorage({ destination: (req, file, cb) => cb(null, config.mediaDir) }),
    // Busboy signals the limit on equality.
    limits: { fileSize: config.maxUploadBytes + 1, files: 1, fields: 0 },
    fileFilter: (req, file, cb) => cb(null, ALLOWED_MIMES.has(file.mimetype) && !!mediaType(file.originalname) && !file.originalname.startsWith('.')),
  })
  upload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.message })
    if (err) return next(err)
    if (!req.file) return res.status(400).json({ error: 'No valid file received' })
    next()
  })
}, async (req, res, next) => {
  const { path: tmp, originalname } = req.file
  const name = originalname.replace(/[/\\:*?"<>|]/g, '_')
  try {
    let result
    try {
      await runScanAndWait(async (index) => {
        const { dest } = await placeFile(tmp, path.join(config.mediaDir, name))
        const file_id = await index(dest, { source: 'user', by: actorFromReq(req), detail: { original_name: originalname } })
        result = { ok: true, filename: path.basename(dest), file_id }
      })
    } finally { await fs.rm(tmp, { force: true }) }
    res.json(result)
  } catch (err) { next(err) }
})

export default router
