// Migration 21: the date the source post was published, shown in the file's Info. Purely additive.
export const version = 21
export const name = 'source-posted'

export function up(db) {
  db.exec('ALTER TABLE files ADD COLUMN source_posted_at TEXT;')
}
