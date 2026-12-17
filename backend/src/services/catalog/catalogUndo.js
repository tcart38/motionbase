import { digest } from './catalogSelection.js'
import { undoCatalogMoments } from './catalogMoments.js'
import { HttpError } from '../errors.js'

// Execute exactly the same plan for preview and commit. A rollback-only savepoint
// lets SQLite account for dependencies after withdrawing untouched drafts.
export function undoPlan(db, id, commit = false, hash) {
  const rollback = Symbol()
  let plan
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
        preserve_tags: candidates.filter((t) => !remove_tags.some((r) => r.id === t.id)),
        hide_descriptions: descriptions.filter((d) => !d.description_edited),
        preserve_descriptions: descriptions.filter((d) => d.description_edited),
      }
      plan.undo_hash = digest(plan)
      if (!commit) throw rollback
      if (hash != null && hash !== plan.undo_hash) throw new HttpError(409, 'Undo plan changed. Preview again.')
    })()
  } catch (e) {
    if (e !== rollback) throw e
  }
  return plan
}
