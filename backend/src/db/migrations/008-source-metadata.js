// Migration 8: source metadata an agent can set on a file (original author, caption, post id) and a cached
// perceptual fingerprint used to find duplicates by content. Purely additive.
export const version = 8
export const name = 'source-metadata'

export function up(db) {
  db.exec(`
    ALTER TABLE files ADD COLUMN uploader_name TEXT;
    ALTER TABLE files ADD COLUMN description TEXT;
    ALTER TABLE files ADD COLUMN source_post_id TEXT;
    ALTER TABLE files ADD COLUMN fingerprint TEXT;
    CREATE INDEX IF NOT EXISTS idx_files_source_post_id ON files(source_post_id);
  `)
}
