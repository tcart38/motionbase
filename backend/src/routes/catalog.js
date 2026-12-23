import { planSelection, backlog } from '../services/catalog/catalogSelection.js'
import { momentsEnabled } from '../services/moments.js'
import { undoPlan } from '../services/catalog/catalogUndo.js'
import { results, report } from '../services/catalog/catalogReport.js'
import { readFile } from 'node:fs/promises'
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAdmin } from '../middleware/session.js'
import { actorFromReq } from '../services/history.js'
import {
  startRun,
  draftRun,
  agentStart,
  control,
  editDescription,
  summary,
  resolveReview,
  approveReviews,
  claim,
  submit,
  leasedItem,
} from '../services/catalog/catalog.js'
import { heartbeat } from '../services/ai/workers.js'
import { workerMayTake } from '../services/catalog/catalog.js'
import { publicBaseWithHint } from '../services/publicUrl.js'
import { getFrameAt } from '../services/frames.js'
import { getPathMap } from '../services/folders.js'
import { HttpError } from '../services/errors.js'

const router = Router()
router.use(requireAdmin)
router.get('/', (req, res) => {
  const db = getDb()
  res.json({
    moments_enabled: momentsEnabled(db),
    runs: db
      .prepare('SELECT id FROM catalog_runs ORDER BY id DESC')
      .all()
      .map((r) => summary(db, r.id)),
    categories: db.prepare('SELECT id,name,catalog_policy FROM tag_categories WHERE is_system=0 ORDER BY name').all(),
    folders: [...getPathMap(db)].map(([id, path]) => ({ id, path })),
  })
})
router.get('/backlog', (req, res) => res.json(backlog(getDb())))
router.post('/preview', (req, res) => res.json(planSelection(getDb(), req.body).preview))
router.get('/:id/items', (req, res) => res.json(results(getDb(), req.params.id, req.query)))
router.get('/:id/report', (req, res) => res.json(report(getDb(), req.params.id, req.query)))
router.get('/:id/export', (req, res) => {
  const data = report(getDb(), req.params.id, {}, { all: true })
  res.attachment('catalog-' + data.run.id + '.json').json(data)
})
router.get('/:id/undo-preview', (req, res) => res.json(undoPlan(getDb(), req.params.id)))
router.post('/:id/description/:file', (req, res) =>
  res.json(editDescription(getDb(), req.params.id, req.params.file, req.body, actorFromReq(req))),
)
router.post('/', (req, res) => res.json(startRun(getDb(), req.body)))
router.post('/policy/:id', (req, res) => {
  const policy = req.body.policy
  if (!['locked', 'suggest', 'expand'].includes(policy)) throw new HttpError(400, 'Unknown policy')
  const { changes } = getDb()
    .prepare('UPDATE tag_categories SET catalog_policy=? WHERE id=? AND is_system=0')
    .run(policy, req.params.id)
  if (!changes) throw new HttpError(404, 'Category unavailable')
  res.json({ policy })
})
router.post('/:id/approve-reviews', (req, res) =>
  res.json(approveReviews(getDb(), req.params.id, req.body, actorFromReq(req))),
)
router.post('/:id/review/:file', (req, res) =>
  res.json(
    resolveReview(
      getDb(),
      req.params.id,
      req.params.file,
      req.body.approve === true,
      actorFromReq(req),
      req.body.choices,
      req.body.ai_description,
    ),
  ),
)
router.post('/:id/:action', (req, res) => {
  if (req.params.action === 'undo' && req.body.confirm !== true) throw new HttpError(400, 'Confirm undo')
  res.json(control(getDb(), req.params.id, req.params.action, actorFromReq(req), req.body))
})
export default router

export const agentCatalog = Router()
agentCatalog.get('/', (req, res) => {
  const db = getDb()
  res.json(
    db
      .prepare("SELECT id FROM catalog_runs WHERE state!='undone' ORDER BY id DESC")
      .all()
      .map((r) => summary(db, r.id))
      // The app's own queue is only offered to the worker container, and only while that is switched on.
      .map((r) => (r.app && r.state === 'active' && !workerMayTake(db) ? { ...r, state: 'paused', pause_reason: 'Handled by MotionBase' } : r)),
  )
})
agentCatalog.post('/heartbeat', (req, res) => res.json(heartbeat(getDb(), req.body, req.agent)))
agentCatalog.get('/backlog', (req, res) => res.json(backlog(getDb())))
agentCatalog.post('/draft', (req, res) => res.json(draftRun(getDb(), req.body, req.agent)))
agentCatalog.post('/start', (req, res) => res.json(agentStart(getDb(), req.body, req.agent)))
agentCatalog.get('/:id/report', (req, res) => res.json(report(getDb(), req.params.id, req.query, { agent: true })))
agentCatalog.post('/next', (req, res) =>
  res.json(
    claim(
      getDb(),
      req.body.run_id,
      req.agent,
      req.body.owner,
      publicBaseWithHint(req),
      req.body.recover === true,
      req.body.recover_file_id,
    ),
  ),
)
agentCatalog.post('/submit', (req, res) => res.json(submit(getDb(), req.body, req.agent)))
agentCatalog.post('/renew', (req, res) => {
  const db = getDb()
  const item = leasedItem(db, req.body.lease, req.agent)
  const expires = Date.now() + 3600000
  db.prepare('UPDATE catalog_items SET expires=? WHERE lease=?').run(expires, item.lease)
  res.json({ expires })
})
agentCatalog.post('/sequence', async (req, res, next) => {
  try {
    const db = getDb()
    const item = leasedItem(db, req.body.lease, req.agent)
    const f = db
      .prepare('SELECT * FROM files WHERE id=? AND media_rev=? AND is_missing=0 AND deleted_at IS NULL')
      .get(item.file_id, item.revision)
    const { start, end, count = 6 } = req.body
    if (
      !f ||
      !Number.isFinite(start) ||
      start < 0 ||
      !(end > start && end <= f.duration) ||
      !Number.isInteger(count) ||
      count < 2 ||
      count > 12
    )
      throw new HttpError(400, 'Choose 2–12 frames inside the clip')
    const frames = []
    for (let i = 0; i < count; i++) {
      const ms = Math.round(1000 * (start + ((end - start) * i) / count))
      const jpeg = await getFrameAt(f, { ms, width: 512 })
      frames.push({ ms, data: (await readFile(jpeg)).toString('base64') })
    }
    res.json({ frames })
  } catch (e) {
    next(e)
  }
})
