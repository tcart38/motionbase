// Keep AI Catalog provenance on the existing proposal run. Standalone analyses stay independent.
export const version = 18
export const name = 'catalog-moments'

export function up(db) {
  db.exec(`
    ALTER TABLE media_analysis_runs ADD COLUMN catalog_run INTEGER REFERENCES catalog_runs(id);
    CREATE UNIQUE INDEX catalog_analysis ON media_analysis_runs(catalog_run,file_id,media_rev)
      WHERE catalog_run IS NOT NULL;
    CREATE INDEX proposal_moments ON analysis_proposals(moment_id,run_id);
    ALTER TABLE catalog_items ADD COLUMN moments_analyzed INTEGER NOT NULL DEFAULT 0;
    CREATE VIEW catalog_moment_decisions AS
      SELECT r.catalog_run, r.file_id, r.media_rev, p.id AS proposal_id, p.moment_id, p.decision,
             m.title, m.start_ms, m.end_ms, m.revision, m.deleted_at
      FROM media_analysis_runs r
      JOIN analysis_proposals p ON p.run_id=r.id AND p.kind='moment'
      JOIN moments m ON m.id=p.moment_id AND m.run_id=r.id AND m.file_id=r.file_id
      WHERE r.catalog_run IS NOT NULL;
  `)
}
