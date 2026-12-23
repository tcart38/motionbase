import { digest } from './catalogSelection.js'
import { undoCatalogMoments } from './catalogMoments.js'
import { HttpError } from '../errors.js'
import { recordEvent } from '../history.js'
import { applyRename, planNameUndo } from './catalogRename.js'

// Reverse the review state this run set. A review made since then (different time or reviewer) is kept.
// If another run also finished the file, it takes over the record, as it does for tag ownership.
function undoReviews(db, runId, by) {
  const reset = []
  const items = db
    .prepare('SELECT file_id,review_set FROM catalog_items WHERE run_id=? AND review_set IS NOT NULL ORDER BY file_id')
    .all(runId)
  for (const { file_id, review_set } of items) {
    const f = db.prepare('SELECT * FROM files WHERE id=?').get(file_id)
    if (!f) continue
    const set = JSON.parse(review_set)
    const ours = !!f.reviewed_at && f.reviewed_at === set.reviewed_at && f.reviewed_by === set.reviewed_by
    if (f.reviewed_at && !ours) continue
    const heir = db
      .prepare(
        `SELECT i.run_id FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
        WHERE i.file_id=? AND i.run_id!=? AND i.revision=? AND i.state='done' AND r.state!='undone'
        AND i.review_set IS NULL AND (json_array_length(i.result,'$.added')>0
          OR json_array_length(i.result,'$.existing')>0 OR json_array_length(i.result,'$.accepted')>0)
        ORDER BY i.run_id DESC`,
      )
      .get(file_id, runId, f.media_rev)
    if (heir) {
      db.prepare('UPDATE catalog_items SET review_set=? WHERE run_id=? AND file_id=?').run(review_set, heir.run_id, file_id)
      continue
    }
    const stamped = !!f.agent_reviewed_at && f.agent_reviewed_at === set.agent_reviewed_at
    if (!ours && !stamped) continue
    if (ours) {
      db.prepare('UPDATE files SET reviewed_at=NULL,reviewed_by=NULL,needs_tagging=? WHERE id=?').run(
        set.prior_needs_tagging,
        file_id,
      )
      recordEvent(db, file_id, by, 'unreviewed')
    }
    if (stamped)
      db.prepare('UPDATE files SET agent_reviewed_at=? WHERE id=?').run(set.prior_agent_reviewed_at, file_id)
    reset.push({ file_id })
  }
  return reset
}

// Execute exactly the same plan for preview and commit. A rollback-only savepoint
// lets SQLite account for dependencies after withdrawing untouched drafts.
export function undoPlan(db, id, commit = false, hash, by) {
  const rollback = Symbol()
  let plan
  const moved = []
  try {
    db.transaction(() => {
      const run = db.prepare('SELECT state FROM catalog_runs WHERE id=?').get(id)
      if (!run || run.state === 'undone') throw new HttpError(409, 'Run unavailable')
      const moments = undoCatalogMoments(db, id)
      const remove_links = db
        .prepare(
          `SELECT ft.file_id,t.id tag_id,t.name,c.name category FROM file_tags ft
        JOIN tags t ON t.id=ft.tag_id JOIN tag_categories c ON c.id=t.category_id
        WHERE ft.catalog_run=? AND ft.source='agent' ORDER BY ft.file_id,t.id`,
        )
        .all(id)
      db.prepare("DELETE FROM file_tags WHERE catalog_run=? AND source='agent'").run(id)
      const candidates = db.prepare('SELECT id,name,category_id FROM tags WHERE catalog_run=? ORDER BY id').all(id)
      const remove_tags = db
        .prepare(
          `DELETE FROM tags WHERE catalog_run=?
        AND NOT EXISTS (SELECT 1 FROM file_tags WHERE tag_id=tags.id)
        AND NOT EXISTS (SELECT 1 FROM analysis_proposals WHERE tag_id=tags.id)
        AND NOT EXISTS (SELECT 1 FROM moment_tags WHERE tag_id=tags.id)
        AND NOT EXISTS (SELECT 1 FROM catalog_aliases WHERE tag_id=tags.id)
        RETURNING id,name,category_id`,
        )
        .all(id)
      const descriptions = db
        .prepare(
          "SELECT file_id,ai_description,description_edited FROM catalog_items WHERE run_id=? AND state='done' AND ai_description IS NOT NULL ORDER BY file_id",
        )
        .all(id)
      const cancel_leases = db
        .prepare(
          "SELECT file_id,owner,expires FROM catalog_items WHERE run_id=? AND state='watching' AND expires>? ORDER BY file_id",
        )
        .all(id, Date.now())
      plan = {
        cancel_leases,
        moments,
        remove_links,
        remove_tags,
        reset_reviews: undoReviews(db, id, by),
        preserve_tags: candidates.filter((t) => !remove_tags.some((r) => r.id === t.id)),
        hide_descriptions: descriptions.filter((d) => !d.description_edited),
        preserve_descriptions: descriptions.filter((d) => d.description_edited),
        restore_names: planNameUndo(db, id),
      }
      plan.undo_hash = digest(plan)
      if (!commit) throw rollback
      if (hash != null && hash !== plan.undo_hash) throw new HttpError(409, 'Undo plan changed. Preview again.')
      for (const n of plan.restore_names) moved.push(applyRename(db, n.file_id, n.to, by))
    })()
  } catch (e) {
    if (e === rollback) return plan
    for (const back of moved.reverse()) back?.()
    throw e
  }
  return plan
}
