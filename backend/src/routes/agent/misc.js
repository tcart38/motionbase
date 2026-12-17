import { Router } from 'express'
import { buildTaxonomy } from '../../services/taxonomy.js'
import { startHere } from '../../services/startHere.js'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { buildFileFilter } from '../../services/fileQuery.js'
import { requiresConfirmation } from '../../services/agentUpdates.js'
import { listActivity, getActivity, revertActivity } from '../../services/activity.js'
import { ffmpegAvailable } from '../../services/frames.js'
import { actorFromAgent } from '../../services/history.js'
import { healthCheck, exportMetadata } from '../../services/housekeeping.js'
import { getStyleGuide } from '../../services/agentOps.js'
import { version, wrap, STATUSES, parseId } from './shared.js'

const router = Router()

router.get('/start-here', (req, res) => res.json(startHere(getDb(), req.agent)))

router.get('/status', wrap(async (req, res) => {
  const db = getDb()
  const count = (status) => {
    const { where, params } = buildFileFilter(db, { status })
    return db.prepare(`SELECT COUNT(*) AS n FROM files f WHERE ${where}`).get(...params).n
  }
  const now = new Date().toISOString()
  const { leased } = db.prepare(
    'SELECT COUNT(*) AS leased FROM files WHERE is_missing = 0 AND deleted_at IS NULL AND lease_until > ?'
  ).get(now)
  res.json({
    version,
    server_time: now,
    agent: req.agent.name,
    requires_confirmation: requiresConfirmation(db),
    ffmpeg: await ffmpegAvailable(),
    counts: Object.fromEntries(STATUSES.map((s) => [s, count(s)])),
    leased,
  })
}))

router.get('/taxonomy', (req, res) => {
  const db = getDb()
  res.json({ ...buildTaxonomy(db), style_guide: getStyleGuide(db) })
})

router.get('/activity', (req, res) => {
  const db = getDb()
  if (req.query.id) {
    const a = getActivity(db, parseId(req.query.id))
    if (!a) throw new HttpError(404, 'Not found')
    return res.json(a)
  }
  res.json(listActivity(db, req.query))
})

// Undo one of this token's own changes (or any, for the env token). Same effect as Revert in the web UI.
router.post('/activity/:id/undo', (req, res) => {
  const db = getDb()
  const row = db.prepare('SELECT token_id FROM agent_activity WHERE id = ?').get(parseId(req.params.id))
  if (!row) throw new HttpError(404, 'Not found')
  if (req.agent.tokenId != null && row.token_id !== req.agent.tokenId) throw new HttpError(403, 'You can only undo changes made with your own token; ask the user to revert others in MotionBase')
  res.json(revertActivity(db, parseId(req.params.id), { by: actorFromAgent(req.agent) }))
})

router.get('/health', wrap(async (req, res) => res.json(await healthCheck(getDb()))))
router.post('/export', wrap(async (req, res) => res.json(await exportMetadata(getDb(), req.body || {}))))

export default router
