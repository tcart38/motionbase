import { Router } from 'express'
import { getDb } from '../db/index.js'
import { actorFromReq } from '../services/history.js'
import { buildFileFilter } from '../services/fileQuery.js'
import { searchMoments } from '../services/momentSearch.js'
import { getFrameAt } from '../services/frames.js'
import { listProposals, decideProposals, filesWithPending } from '../services/proposals.js'
import { requireMoments, listMoments, createMoment, updateMoment, deleteMoment, restoreMoment, getMoment, serializeMoment } from '../services/moments.js'

// Mounted at /api. Everything answers 404 {code: 'moments_disabled'} while the moments_enabled setting is off.
const router = Router()
const gate = (req, res, next) => { try { requireMoments(getDb()) } catch (e) { return next(e) } next() }
const id = (req, name = 'id') => { const n = Number(req.params[name]); return Number.isInteger(n) && n > 0 ? n : 0 }
const truthy = (v) => ['1', 'true', 'yes'].includes(String(v).toLowerCase())

router.get('/files/:id/moments', gate, (req, res) => {
  res.json({ moments: listMoments(getDb(), id(req), { includeDeleted: truthy(req.query.include_deleted) }) })
})
router.post('/files/:id/moments', gate, (req, res) => {
  res.status(201).json(createMoment(getDb(), id(req), req.body || {}, actorFromReq(req)))
})
// GET /api/moments/search?q=pill typography&moment_tags=3,9&favorites=1&folder=2&tags=5&limit=20&cursor=
// q / moment_tags must match the same moment; the other filters are the Library's (whole-clip) filters.
router.get('/moments/search', gate, (req, res) => {
  const db = getDb()
  const { q = '', moment_tags: momentTags = '', limit, cursor, view = 'all', tags = '', search = '', favorites = '', untagged = '', folder = '', subfolders = '', status = '', source = '', uploader = '', duration_min: durationMin = '', duration_max: durationMax = '' } = req.query
  const filter = buildFileFilter(db, { view, tags, search, favorites, untagged, folder, subfolders, status, source, uploader, durationMin, durationMax })
  res.json(searchMoments(db, { filter, q, momentTags, limit, cursor }))
})
// A representative frame: the middle of the range. The URL changes with the revision so edits refresh it.
router.get('/moments/:id/frame.jpg', gate, async (req, res, next) => {
  try {
    const db = getDb()
    const m = getMoment(db, id(req))
    const file = db.prepare('SELECT * FROM files WHERE id = ? AND is_missing = 0').get(m.file_id)
    if (!file) return res.status(404).json({ error: 'File not found' })
    const jpg = await getFrameAt(file, { ms: Math.round((m.start_ms + m.end_ms) / 2), width: req.query.width })
    res.set('Cache-Control', 'private, max-age=300').type('image/jpeg').sendFile(jpg)
  } catch (e) { next(e) }
})
// Suggestions from agents, waiting for a person. GET /api/proposals/pending lists files with something to review (Inbox badge).
router.get('/proposals/pending', gate, (req, res) => { res.json({ files: filesWithPending(getDb()) }) })
router.get('/files/:id/proposals', gate, (req, res) => {
  res.json(listProposals(getDb(), id(req), { state: ['pending', 'all'].includes(req.query.state) ? req.query.state : 'open' }))
})
// { accept: [proposal ids], reject: [...], reopen: [...], edits: { "<proposal id>": {start_ms, end_ms, title, description, sound_cue, revision} } }
router.post('/files/:id/proposals/decide', gate, (req, res) => {
  res.json(decideProposals(getDb(), id(req), req.body || {}, actorFromReq(req)))
})
router.get('/moments/:id', gate, (req, res) => {
  const db = getDb()
  res.json({ moment: serializeMoment(db, getMoment(db, id(req))) })
})
router.patch('/moments/:id', gate, (req, res) => {
  res.json(updateMoment(getDb(), id(req), req.body || {}, actorFromReq(req)))
})
router.delete('/moments/:id', gate, (req, res) => {
  const rev = req.query.revision === undefined ? undefined : Number(req.query.revision)
  res.json(deleteMoment(getDb(), id(req), actorFromReq(req), { revision: rev }))
})
router.post('/moments/:id/restore', gate, (req, res) => {
  res.json(restoreMoment(getDb(), id(req), actorFromReq(req)))
})

export default router
