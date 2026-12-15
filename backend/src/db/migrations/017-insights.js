export const version = 17
export const name = 'catalog-insights'

export function up(db) {
  db.exec(`
    ALTER TABLE catalog_runs ADD COLUMN failure_limit INTEGER NOT NULL DEFAULT 3;
    ALTER TABLE catalog_runs ADD COLUMN tag_limit INTEGER NOT NULL DEFAULT 20;
    ALTER TABLE catalog_runs ADD COLUMN min_confidence REAL NOT NULL DEFAULT 0.8;
    ALTER TABLE catalog_runs ADD COLUMN unit_cost REAL;
    ALTER TABLE catalog_runs ADD COLUMN pause_reason TEXT;
    ALTER TABLE catalog_runs ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_runs ADD COLUMN new_names INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_items ADD COLUMN started INTEGER;
    ALTER TABLE catalog_items ADD COLUMN elapsed_ms INTEGER;
    ALTER TABLE catalog_items ADD COLUMN ai_description TEXT;
    ALTER TABLE catalog_items ADD COLUMN tokens INTEGER;
    ALTER TABLE catalog_items ADD COLUMN cost_usd REAL;
    ALTER TABLE file_tags ADD COLUMN confidence REAL;
    CREATE INDEX catalog_by_file ON catalog_items(file_id,revision,run_id DESC);
    CREATE VIEW current_descriptions AS
      SELECT i.file_id,i.revision,i.ai_description,i.run_id FROM catalog_items i
      JOIN catalog_runs r ON i.run_id=r.id
      WHERE r.state!='undone' AND i.state='done' AND i.ai_description IS NOT NULL;
    CREATE TABLE visual_features (
      file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, features TEXT
    );
    CREATE TABLE catalog_aliases (
      category_id INTEGER NOT NULL REFERENCES tag_categories(id) ON DELETE CASCADE,
      alias TEXT NOT NULL, tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY(category_id,alias)
    );
  `)
}
