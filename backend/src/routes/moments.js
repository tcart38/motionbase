import { Router } from 'express'
import { getDb } from '../db/index.js'
import { actorFromReq } from '../services/history.js'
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
