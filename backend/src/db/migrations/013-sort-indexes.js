// Migration 13: indexes that match the library sort orders (sort key, then id), so keyset paging and
// "next file" lookups walk an index instead of sorting every matching row. Additive.
export const version = 13
export const name = 'sort-indexes'

export function up(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_files_date_added_id ON files(date_added, id);
    CREATE INDEX IF NOT EXISTS idx_files_filename_id ON files(filename, id);
    CREATE INDEX IF NOT EXISTS idx_files_duration_id ON files(duration, id);
  `)
}
