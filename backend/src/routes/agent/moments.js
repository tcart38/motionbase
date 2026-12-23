import { Router } from 'express'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { actorFromAgent } from '../../services/history.js'
import { requireMoments, listMoments } from '../../services/moments.js'
import { searchMoments } from '../../services/momentSearch.js'
import { submitProposals, listProposals } from '../../services/proposals.js'
import { parseId, requireFile, filterFromParams } from './shared.js'

const router = Router()

// ---- moments (read-only for agents; answer 404 moments_disabled while the setting is off) --------------------------
router.get('/files/:id/moments', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const id = parseId(req.params.id)
  requireFile(db, id)
  const moments = listMoments(db, id).filter((m) => m.review_state === 'accepted')
  const rev = db.prepare('SELECT media_rev FROM files WHERE id = ?').get(id)?.media_rev
  res.json({ file_id: id, media_rev: rev, moments: moments.map((m) => ({
    id: m.id, start_ms: m.start_ms, end_ms: m.end_ms, title: m.title, description: m.description, sound_cue: m.sound_cue,
    review_state: m.review_state, revision: m.revision, stale: m.stale, tags: m.tags.map((t) => `${t.category}/${t.name}`),
  })) })
})

// Agents PROPOSE moments, tags, a description and measurements; a person reviews them on the Review page. Drafts only:
// nothing is searchable until accepted and the file is never marked reviewed. dry_run:true validates and previews.
router.post('/files/:id/analysis-proposals', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const id = parseId(req.params.id)
  requireFile(db, id)
  const body = req.body || {}
  if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') throw new HttpError(400, 'dry_run must be a boolean')
  const out = submitProposals(db, id, body, actorFromAgent(req.agent), { dryRun: body.dry_run === true })
  res.status(out.applied && !out.replayed ? 201 : 200).json(out)
})
// What was proposed for this file and what people decided (rejected ones are not resubmitted). state: open (default) | pending | all
router.get('/files/:id/analysis-proposals', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const id = parseId(req.params.id)
  requireFile(db, id)
  res.json(listProposals(db, id, { state: ['pending', 'all'].includes(req.query.state) ? req.query.state : 'open' }))
})

// q + moment_tags must match the same moment; every other filter is the usual file filter (whole-clip tags etc.).
router.get('/moments/search', (req, res) => {
  const db = getDb()
  requireMoments(db)
  const filter = filterFromParams(db, req.query)
  res.json(searchMoments(db, { filter, q: req.query.q, momentTags: req.query.moment_tags, limit: req.query.limit, cursor: req.query.cursor }))
})

export default router
