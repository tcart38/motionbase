import { Router } from 'express'
import { buildTaxonomy } from '../../services/taxonomy.js'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { buildFileFilter } from '../../services/fileQuery.js'
import { clampInt } from '../../services/frames.js'
import { getStyleGuide } from '../../services/agentOps.js'
import { STATUSES, serializeFiles } from './shared.js'

const router = Router()

// Claim a batch of files for processing. Leases are advisory and expire on their own.
function claimFiles(db, agent, body) {
  const { status = 'pending', owner } = body || {}
  if (!STATUSES.includes(status) || status === 'all') throw new HttpError(400, `status must be one of ${STATUSES.filter((s) => s !== 'all').join(', ')}`)
  const limit = clampInt(body?.limit, 10, 1, 100)
  const leaseSeconds = clampInt(body?.lease_seconds, 900, 30, 3600)
  const who = typeof owner === 'string' && owner.trim() ? owner.trim().slice(0, 80) : agent.name

  const now = new Date()
  const until = new Date(now.getTime() + leaseSeconds * 1000).toISOString()
  const { where, params } = buildFileFilter(db, { status })
  const rows = db.transaction(() => {
    const picked = db.prepare(`
      SELECT f.* FROM files f
      WHERE ${where} AND f.file_type='video' AND f.flagged_at IS NULL AND (f.lease_until IS NULL OR f.lease_until <= ?)
      ORDER BY f.id LIMIT ?
    `).all(...params, now.toISOString(), limit)
    const upd = db.prepare('UPDATE files SET lease_owner = ?, lease_until = ? WHERE id = ?')
    for (const f of picked) { upd.run(who, until, f.id); f.lease_owner = who; f.lease_until = until }
    return picked
  })()
  return { owner: who, lease_until: rows.length ? until : null, lease_seconds: leaseSeconds, files: serializeFiles(db, rows) }
}

router.post('/queue/claim', (req, res) => {
  res.json(claimFiles(getDb(), req.agent, req.body))
})

// Claim + everything needed to categorize in ONE call: the files, the taxonomy, the style guide, a few already
// reviewed files as examples, and the rules of the workflow.
router.post('/queue/next-batch', (req, res) => {
  const db = getDb()
  const claim = claimFiles(db, req.agent, { limit: 8, ...req.body })
  const {where,params} = buildFileFilter(db,{status:req.body?.status || 'pending'})
  const queue = db.prepare(`SELECT COUNT(*) AS eligible, COUNT(CASE WHEN lease_until>? THEN 1 END) AS leased
    FROM files f WHERE ${where} AND f.file_type='video' AND f.flagged_at IS NULL`).get(new Date().toISOString(),...params)
  const nEx = clampInt(req.body?.examples, 3, 0, 10)
  const examples = nEx ? serializeFiles(db, db.prepare(`
    SELECT f.* FROM files f WHERE f.reviewed_at IS NOT NULL AND f.deleted_at IS NULL AND f.is_missing = 0
      AND EXISTS (SELECT 1 FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id WHERE ft.file_id = f.id AND c.is_system = 0)
    ORDER BY f.reviewed_at DESC LIMIT ?`).all(nEx)).map((f) => ({ id: f.id, filename: f.filename, notes: f.notes?.slice(0, 300) ?? null, tags_by_category: f.tags_by_category })) : []
  const count = (status) => { const { where, params } = buildFileFilter(db, { status }); return db.prepare(`SELECT COUNT(*) AS n FROM files f WHERE ${where}`).get(...params).n }
  res.json({
    ...claim,
    claimed: claim.files.length,
    queue: { ...queue, available: queue.eligible - queue.leased, finished: queue.eligible === 0 },
    remaining: { pending: count('pending'), flagged: count('flagged') },
    taxonomy: buildTaxonomy(db),
    style_guide: getStyleGuide(db),
    examples,
    workflow: [
      'Look at each file (motionbase_view_contact_sheet; motionbase_get_transcript when someone talks).',
      'Prefer existing tags; follow the style guide when creating new ones.',
      'motionbase_update_files with dry_run:true, then for real; mark_reviewed only when confident.',
      'When unsure, do NOT guess: set flag {reason, confidence} so a human reviews it.',
      'Release files you do not finish (motionbase_release_files), then call next_batch again.',
    ],
  })
})

// Release leases held by this owner: { file_ids? (default: all), owner? }
router.post('/queue/release', (req, res) => {
  const db = getDb()
  const { file_ids, owner } = req.body || {}
  const who = typeof owner === 'string' && owner.trim() ? owner.trim() : req.agent.name
  let released
  if (file_ids === undefined) {
    released = db.prepare('UPDATE files SET lease_owner = NULL, lease_until = NULL WHERE lease_owner = ?').run(who).changes
  } else {
    if (!Array.isArray(file_ids) || !file_ids.every(Number.isInteger)) throw new HttpError(400, 'file_ids must be an array of integers')
    const stmt = db.prepare('UPDATE files SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ?')
    released = db.transaction(() => file_ids.reduce((n, id) => n + stmt.run(id, who).changes, 0))()
  }
  res.json({ released, owner: who })
})

export default router
