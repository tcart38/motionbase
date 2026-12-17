import { Router } from 'express'
import path from 'path'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { clampInt, getFrame, getContactSheet, getFrameTimes, effectiveCount, resolveRange, MAX_FRAMES, MAX_WIDTH } from '../../services/frames.js'
import { wrap, BASE, parseId, requireFile } from './shared.js'

const router = Router()

// ---- frames ------------------------------------------------------------------

function frameParams(req) {
  return {
    count: clampInt(req.query.count, 8, 1, MAX_FRAMES),
    width: clampInt(req.query.width, 640, 64, MAX_WIDTH),
  }
}

router.get('/files/:id/frames', (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const { count, width } = frameParams(req)
  const n = effectiveCount(file, count)
  const times = getFrameTimes(file, n)
  const prefix = `${BASE}/files/${file.id}`
  res.json({
    file_id: file.id, file_type: file.file_type, duration: file.duration, count: n, width,
    frames: times.map((t, i) => ({ index: i, time_seconds: t, url: `${prefix}/frames/${i}.jpg?count=${n}&width=${width}` })),
    contact_sheet_url: `${prefix}/contact-sheet.jpg?count=${n}&cols=${Math.min(3, n)}`,
  })
})

function sendJpeg(res, file, headers = {}) {
  res.set({ 'Cache-Control': 'private, max-age=300', ...headers })
  res.type('image/jpeg').sendFile(file)
}

router.get('/files/:id/frames/:index.jpg', wrap(async (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const { count, width } = frameParams(req)
  const index = Number(req.params.index)
  if (!Number.isInteger(index) || index < 0) throw new HttpError(400, 'Invalid frame index')
  sendJpeg(res, await getFrame(file, { index, count, width }))
}))

router.get('/files/:id/contact-sheet.jpg', wrap(async (req, res) => {
  const db = getDb()
  const file = requireFile(db, parseId(req.params.id))
  const count = clampInt(req.query.count, 9, 1, MAX_FRAMES)
  const cols = clampInt(req.query.cols, 3, 1, MAX_FRAMES)
  const range = resolveRange(file, req.query.start, req.query.end)
  const { path: p, times, layout } = await getContactSheet(file, { count, cols, range })
  sendJpeg(res, p, {
    'X-Frame-Times': times.join(','),
    'X-Sheet-Layout': `${layout.cols}x${layout.rows}`,
  })
}))

router.get('/files/:id/thumbnail.jpg', (req, res) => {
  const file = requireFile(getDb(), parseId(req.params.id))
  if (!file.thumbnail_path || !existsSync(file.thumbnail_path)) throw new HttpError(404, 'No thumbnail')
  sendJpeg(res, file.thumbnail_path)
})

export default router
