// Migration 7: remember which URL a file was imported from so re-importing the same URL is skipped.
export const version = 7
export const name = 'source-url'

export function up(db) {
  db.exec(`
    ALTER TABLE files ADD COLUMN source_url TEXT;
    CREATE INDEX IF NOT EXISTS idx_files_source_url ON files(source_url);
  `)
}
