// Migration 10: media revision. A file replaced at the same path keeps its row, so cached derivatives
// (thumbnail, transcript) must be invalidated when the bytes change. Additive.
//  - files.file_mtime_ms: mtime seen at the last scan (with file_size, the change fingerprint)
//  - files.media_rev: bumped whenever a scan sees the file's size/mtime change
//  - transcripts.media_rev: the revision the transcript was made from; a mismatch means stale
export const version = 10
export const name = 'media-revision'

export function up(db) {
  db.exec(`
    ALTER TABLE files ADD COLUMN file_mtime_ms INTEGER;
    ALTER TABLE files ADD COLUMN media_rev INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE transcripts ADD COLUMN media_rev INTEGER NOT NULL DEFAULT 1;
  `)
}
