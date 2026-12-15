export const version = 19
export const name = 'catalog-audit'

export function up(db) {
  db.exec(`
    ALTER TABLE catalog_runs ADD COLUMN selection TEXT;
    ALTER TABLE catalog_runs ADD COLUMN snapshot TEXT;
    ALTER TABLE catalog_runs ADD COLUMN snapshot_hash TEXT;
    ALTER TABLE catalog_runs ADD COLUMN quality TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE catalog_runs ADD COLUMN generate_moments INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_runs ADD COLUMN require_coverage INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_runs ADD COLUMN token_budget INTEGER;
    ALTER TABLE catalog_runs ADD COLUMN cost_budget REAL;
    ALTER TABLE catalog_runs ADD COLUMN since_checkpoint INTEGER NOT NULL DEFAULT 0;

    ALTER TABLE catalog_items ADD COLUMN duration REAL;
    ALTER TABLE catalog_items ADD COLUMN bytes INTEGER;
    ALTER TABLE catalog_items ADD COLUMN coverage TEXT;
    ALTER TABLE catalog_items ADD COLUMN withdrawn_moments TEXT;
    CREATE INDEX catalog_proposal_children ON analysis_proposals(moment_id,run_id);
    ALTER TABLE catalog_items ADD COLUMN usage TEXT;
    ALTER TABLE catalog_items ADD COLUMN failure_code TEXT;
    ALTER TABLE catalog_items ADD COLUMN reasoning_effort TEXT;
    ALTER TABLE catalog_items ADD COLUMN prompt_version TEXT;
    ALTER TABLE catalog_items ADD COLUMN methodology TEXT;
    ALTER TABLE catalog_items ADD COLUMN description_edited INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_items ADD COLUMN watched_full_video INTEGER;

    UPDATE catalog_items AS i SET (duration,bytes) = (
      SELECT duration,file_size FROM files WHERE id=i.file_id AND media_rev=i.revision
    );

    -- Preserve a failed decision before manual retry. Never archive lease credentials.
    CREATE TABLE catalog_failures (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, file_id INTEGER NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, decision TEXT NOT NULL,
      FOREIGN KEY(run_id,file_id) REFERENCES catalog_items(run_id,file_id)
    );
    CREATE INDEX catalog_failures_item ON catalog_failures(run_id,file_id);

    DROP VIEW current_descriptions;
    CREATE VIEW current_descriptions AS
      SELECT i.file_id,i.revision,i.ai_description,i.run_id FROM catalog_items i
      JOIN catalog_runs r ON i.run_id=r.id
      WHERE (r.state!='undone' OR i.description_edited=1) AND i.state='done' AND i.ai_description IS NOT NULL;

    CREATE TRIGGER preserve_edited_catalog_links AFTER UPDATE OF tag_id,file_id,source,confidence ON file_tags
      WHEN OLD.catalog_run IS NOT NULL BEGIN
        UPDATE file_tags SET catalog_run=NULL WHERE file_id=NEW.file_id AND tag_id=NEW.tag_id;
      END;
  `)
}
