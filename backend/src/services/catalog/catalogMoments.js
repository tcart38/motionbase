import { HttpError } from '../errors.js'
import { actorFromAgent } from '../history.js'
import { checkTags, requireMoments } from '../moments.js'
import { AUTOMATIC, addProposedTag, resolveTag, submitProposals } from '../proposals.js'

// Called only from the lease-bound catalog submission transaction, including its
// rollback-only preview. Never forward arbitrary fields or measurements to the proposal API.
export function proposeCatalogMoments(db, item, body, agent) {
  requireMoments(db)
  if (!Array.isArray(body.moments)) throw new HttpError(400, 'Include moments, using [] if none are useful')
  if (!body.moments.length) return { proposed: 0, skipped: [] }
  const result = submitProposals(
    db,
    item.file_id,
    {
      idempotency_key: String(item.run_id),
      media_rev: item.revision,
      model: body.model,
      prompt_version: body.prompt_version,
      schema_version: 'catalog-moments-1',
      moments: body.moments,
    },
    actorFromAgent(agent),
    { catalogRun: item.run_id },
  )
  return { proposed: result.added.moments, skipped: result.skipped }
}

// After a whole-video taxonomy decision, approved names and remembered aliases are added
// to undecided or automatically accepted Moments. Never change a human-decided, edited or stale Moment.
export function refreshCatalogMomentTags(db, fileId) {
  const pending = db
    .prepare(
      `
    SELECT p.* FROM catalog_moment_decisions d
    JOIN analysis_proposals p ON p.id=d.proposal_id
    JOIN files f ON f.id=d.file_id AND f.media_rev=d.media_rev
    WHERE d.file_id=? AND (d.decision='pending' OR p.decided_by_label=?) AND d.deleted_at IS NULL AND d.revision=1
  `,
    )
    .all(fileId, AUTOMATIC)
  for (const p of pending) {
    const meta = JSON.parse(p.value_json)
    if (!meta.unresolved_tags?.length) continue
    const ids = db
      .prepare('SELECT tag_id FROM moment_tags WHERE moment_id=?')
      .all(p.moment_id)
      .map((t) => t.tag_id)
    const waiting = []
    for (const label of meta.unresolved_tags) {
      let id
      try {
        id = resolveTag(db, label, true)
        if (id && !ids.includes(id)) checkTags(db, [...ids, id])
      } catch (err) {
        // A renamed, ambiguous or incompatible category must not block the file review.
        if (!(err instanceof HttpError)) throw err
        id = null
      }
      if (!id) waiting.push(label)
      else if (!ids.includes(id)) {
        addProposedTag(db, p.run_id, p.moment_id, id, { ...meta, fingerprint: p.fingerprint }, undefined, p.decided_by_label === AUTOMATIC)
        ids.push(id)
      }
    }
    if (waiting.length !== meta.unresolved_tags.length) {
      db.prepare('UPDATE analysis_proposals SET value_json=? WHERE id=?').run(
        JSON.stringify({ ...meta, unresolved_tags: waiting }),
        p.id,
      )
    }
  }
}

export function previewMomentUndo(db, runId) {
  const remove = [],
    preserve = []
  const rows = db
    .prepare(
      `
    SELECT d.*, m.review_state, p.decided_by_label IS @auto AS automatic,
      EXISTS (SELECT 1 FROM analysis_proposals a WHERE a.moment_id=m.id
              AND (a.run_id!=m.run_id OR (a.decision!='pending' AND a.decided_by_label IS NOT @auto))) AS decided,
      EXISTS (SELECT 1 FROM moment_tags t WHERE t.moment_id=m.id AND (t.provenance!='agent'
              OR t.review_state!=CASE WHEN m.review_state='accepted' THEN 'accepted' ELSE 'draft' END)) AS edited_tags
    FROM catalog_moment_decisions d JOIN moments m ON m.id=d.moment_id
    JOIN analysis_proposals p ON p.id=d.proposal_id
    WHERE d.catalog_run=@run ORDER BY d.file_id, d.proposal_id
  `,
    )
    .all({ run: runId, auto: AUTOMATIC })
  for (const { decided, edited_tags, review_state, automatic, ...row } of rows) {
    if (row.decision !== 'pending' && !automatic) preserve.push({ ...row, reason: row.decision })
    else if (row.deleted_at || row.revision !== 1 || review_state !== (automatic ? 'accepted' : 'draft') || decided || edited_tags) {
      preserve.push({ ...row, reason: 'Edited or reviewed separately' })
    } else remove.push(row)
  }
  return { remove, preserve }
}

// A compact audit record is independent of searchable drafts and foreign keys.
// Use names so evidence remains intelligible if unused vocabulary is removed.
export function momentHistory(db, runId) {
  const rows = db.prepare(`SELECT d.proposal_id,d.moment_id,d.title,d.start_ms,d.end_ms,d.decision,d.deleted_at,
    m.description,m.sound_cue,p.value_json,p.decided_at,p.decided_by_label FROM catalog_moment_decisions d
    JOIN analysis_proposals p ON p.id=d.proposal_id JOIN moments m ON m.id=d.moment_id
    WHERE d.catalog_run=? AND d.file_id=? ORDER BY d.proposal_id`)
  const labels = db.prepare(`SELECT c.name category,t.name,p.decision FROM analysis_proposals p
    JOIN tags t ON t.id=p.tag_id JOIN tag_categories c ON c.id=t.category_id
    WHERE p.kind='tag' AND p.moment_id=? ORDER BY p.id`)
  return (fileId) =>
    rows.all(runId, fileId).map(({ value_json, ...row }) => ({
      ...row,
      ...JSON.parse(value_json),
      tags: labels.all(row.moment_id),
    }))
}

// Withdraw pristine drafts and their tag proposals together. Deleting the Moment
// alone would leave a pending proposal with a NULL moment_id and block future analysis.
export function undoCatalogMoments(db, runId) {
  const plan = previewMomentUndo(db, runId)
  const ids = new Set(plan.remove.map((r) => r.moment_id))
  const history = momentHistory(db, runId)
  const archive = db.prepare('UPDATE catalog_items SET withdrawn_moments=? WHERE run_id=? AND file_id=?')
  for (const fileId of new Set(plan.remove.map((r) => r.file_id))) {
    const records = history(fileId).filter((d) => ids.has(d.moment_id))
    archive.run(JSON.stringify(records), runId, fileId)
  }
  const withdraw = db.prepare(`DELETE FROM analysis_proposals WHERE moment_id=? AND (decision='pending' OR decided_by_label=?)
    AND run_id IN (SELECT id FROM media_analysis_runs WHERE catalog_run=?)`)
  const remove = db.prepare('DELETE FROM moments WHERE id=? AND revision=1') // the plan already excluded human-touched rows
  for (const row of plan.remove) {
    withdraw.run(row.moment_id, AUTOMATIC, runId)
    remove.run(row.moment_id)
  }
  return plan
}
