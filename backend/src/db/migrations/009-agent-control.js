// Migration 9: what agents need to run a library on their own. Additive.
//  - agent_activity.undo_json: a journal of inverse steps so deletes, merges, renames and taxonomy edits can be undone
//  - position on categories and tags (agent-controlled order)
//  - files.flag_*: "a human should look at this" with a reason and optional confidence
//  - transcripts: cached speech-to-text per file
export const version = 9
export const name = 'agent-control'

export function up(db) {
  db.exec(`
    ALTER TABLE agent_activity ADD COLUMN undo_json TEXT;
    ALTER TABLE tag_categories ADD COLUMN position INTEGER;
    ALTER TABLE tags ADD COLUMN position INTEGER;
    ALTER TABLE files ADD COLUMN flagged_at TEXT;
    ALTER TABLE files ADD COLUMN flag_reason TEXT;
    ALTER TABLE files ADD COLUMN flag_confidence REAL;
    CREATE INDEX IF NOT EXISTS idx_files_flagged ON files(flagged_at);
    CREATE TABLE transcripts (
      file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
      text TEXT NOT NULL DEFAULT '',
      segments_json TEXT,
      language TEXT,
      model TEXT,
      has_speech INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}
