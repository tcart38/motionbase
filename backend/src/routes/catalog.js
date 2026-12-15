import { readFile } from 'node:fs/promises'
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAdmin } from '../middleware/session.js'
import { actorFromReq } from '../services/history.js'
import { startRun, control, summary, resolveReview, claim, submit, leasedItem } from '../services/catalog.js'
import { publicBaseWithHint } from '../services/publicUrl.js'
import { getFrameAt } from '../services/frames.js'
import { getPathMap } from '../services/folders.js'
import { HttpError } from '../services/errors.js'

const router = Router()
router.use(requireAdmin)
router.get('/', (req, res) => {
  const db = getDb()
  res.json({
    runs: db
      .prepare('SELECT id FROM catalog_runs ORDER BY id DESC')
      .all()
      .map((r) => summary(db, r.id)),
    categories: db.prepare('SELECT id,name,catalog_policy FROM tag_categories WHERE is_system=0 ORDER BY name').all(),
    folders: [...getPathMap(db)].map(([id, path]) => ({ id, path })),
  })
})
router.get('/:id/items', (req, res) => {
  const state = req.query.state || ''
  const rows = getDb()
    .prepare(
      `SELECT file_id,filename,owner,model,evidence,ai_description,proposals,result,attempts,
    CASE WHEN state='watching' AND expires<=? THEN 'pending' ELSE state END AS status
    FROM catalog_items WHERE run_id=? AND (?='' OR status=?) AND file_id>? ORDER BY file_id LIMIT 51`,
    )
    .all(Date.now(), req.params.id, state, state, Number(req.query.after || 0))
  res.json({ items: rows.slice(0, 50), more: rows.length > 50 })
})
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
router.post('/:id/review/:file', (req, res) =>
  res.json(
    resolveReview(
      getDb(),
      req.params.id,
      req.params.file,
      req.body.approve === true,
      actorFromReq(req),
      req.body.choices,
    ),
  ),
)
router.post('/:id/:action', (req, res) => {
  if (req.params.action === 'undo' && req.body.confirm !== true) throw new HttpError(400, 'Confirm undo')
  res.json(control(getDb(), req.params.id, req.params.action, actorFromReq(req)))
})
export default router

export const agentCatalog = Router()
agentCatalog.get('/', (req, res) => {
  const db = getDb()
  res.json(
    db
      .prepare("SELECT id FROM catalog_runs WHERE state!='undone' ORDER BY id DESC")
      .all()
      .map((r) => summary(db, r.id)),
  )
})
agentCatalog.post('/next', (req, res) =>
  res.json(
    claim(getDb(), req.body.run_id, req.agent, req.body.owner, publicBaseWithHint(req), req.body.recover === true),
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
