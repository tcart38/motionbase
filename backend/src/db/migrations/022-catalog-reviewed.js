export const version = 22
export const name = 'catalog-reviewed'

// Catalog runs now mark finished videos reviewed. Apply the same to videos they already finished:
// the latest applied result at the current revision is done, has tags, and nobody has said otherwise.
export function up(db) {
  db.exec('ALTER TABLE catalog_items ADD COLUMN review_set TEXT')
  if (db.prepare("SELECT 1 FROM settings WHERE key='agent_requires_confirmation' AND value='true'").get()) return
  const rows = db
    .prepare(
      `SELECT f.id, f.agent_reviewed_at, f.needs_tagging, i.run_id, coalesce(t.name,i.owner,'catalog') agent
      FROM files f JOIN catalog_items i ON i.file_id=f.id AND i.revision=f.media_rev
      LEFT JOIN api_tokens t ON t.id=i.token_id
      WHERE f.reviewed_at IS NULL AND f.flagged_at IS NULL AND i.state='done'
      AND i.run_id=(SELECT max(l.run_id) FROM catalog_items l JOIN catalog_runs r ON r.id=l.run_id
        WHERE l.file_id=f.id AND l.revision=f.media_rev AND l.state IN ('done','review') AND r.state!='undone')
      AND (json_array_length(i.result,'$.added')>0 OR json_array_length(i.result,'$.existing')>0
        OR json_array_length(i.result,'$.accepted')>0)
      AND EXISTS (SELECT 1 FROM file_tags ft JOIN tags g ON g.id=ft.tag_id
        JOIN tag_categories c ON c.id=g.category_id WHERE ft.file_id=f.id AND c.is_system=0)
      AND NOT EXISTS (SELECT 1 FROM file_events e WHERE e.file_id=f.id AND e.action='unreviewed')`,
    )
    .all()
  const { now } = db.prepare("SELECT datetime('now') now").get()
  const mark = db.prepare(
    'UPDATE files SET needs_tagging=0, reviewed_at=?, reviewed_by=?, agent_reviewed_at=? WHERE id=?',
  )
  const record = db.prepare('UPDATE catalog_items SET review_set=? WHERE run_id=? AND file_id=?')
  const log = db.prepare("INSERT INTO file_events (file_id,actor_label,action,detail_json) VALUES (?,?,'reviewed',?)")
  for (const f of rows) {
    const by = 'agent:' + f.agent
    mark.run(now, by, now, f.id)
    record.run(
      JSON.stringify({
        reviewed_at: now,
        reviewed_by: by,
        agent_reviewed_at: now,
        prior_agent_reviewed_at: f.agent_reviewed_at,
        prior_needs_tagging: f.needs_tagging,
      }),
      f.run_id,
      f.id,
    )
    log.run(f.id, f.agent + ' (agent)', JSON.stringify({ by }))
  }
}
