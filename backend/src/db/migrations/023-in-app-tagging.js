// Migration 23: tagging that MotionBase runs itself (AI provider key or worker container).
//  - files.no_ai: "never tag this video"
//  - catalog_runs.app: the run was queued by the app, not by a connected agent
//  - catalog_items.priority / renamed: "tag this now", and the file name to restore on undo
//  - scene_cuts: cached cut times per file revision, for the player timeline
export const version = 23
export const name = 'in-app-tagging'

export function up(db) {
  db.exec(`
    ALTER TABLE files ADD COLUMN no_ai INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_runs ADD COLUMN app INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_items ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE catalog_items ADD COLUMN renamed TEXT;
    CREATE INDEX catalog_items_state ON catalog_items(state, file_id);
    CREATE TABLE scene_cuts (
      file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
      media_rev INTEGER NOT NULL,
      cuts_json TEXT NOT NULL
    );
  `)
}
