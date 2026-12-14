export const version = 16
export const name = 'video-catalog'

export function up(db) {
  db.exec(`
    ALTER TABLE api_tokens ADD COLUMN catalog_only INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tag_categories ADD COLUMN catalog_policy TEXT NOT NULL DEFAULT 'suggest';
    CREATE TABLE catalog_runs (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, scope TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE catalog_items (
      run_id INTEGER NOT NULL REFERENCES catalog_runs(id), file_id INTEGER NOT NULL,
      filename TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      lease TEXT UNIQUE, owner TEXT, token_id INTEGER, expires INTEGER, delivered INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0, model TEXT, evidence TEXT, proposals TEXT, result TEXT,
      PRIMARY KEY(run_id, file_id)
    );
    CREATE INDEX catalog_queue ON catalog_items(run_id,state,file_id);
    ALTER TABLE file_tags ADD COLUMN catalog_run INTEGER;
    ALTER TABLE tags ADD COLUMN catalog_run INTEGER;
    CREATE INDEX catalog_links ON file_tags(catalog_run) WHERE catalog_run IS NOT NULL;
    CREATE TRIGGER preserve_edited_tags AFTER UPDATE OF name, category_id, description ON tags
      WHEN OLD.catalog_run IS NOT NULL BEGIN
        UPDATE tags SET catalog_run=NULL WHERE id=NEW.id;
      END;
  `)
}
