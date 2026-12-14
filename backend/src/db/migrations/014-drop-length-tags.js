// Migration 14: video length is no longer a tag. Duration is stored on every file and filtered with a range
// (duration_min / duration_max). Removes a user-made "Length" tag category (and its tag assignments) when every tag in
// it is a duration bucket such as "1-2 min", "Under 30s" or "30 sec". A "Length" category holding anything else is
// left alone. Idempotent; a database backup is taken by the runner before it runs.
export const version = 14
export const name = 'drop-length-tags'

const BUCKET = /^[<>≤≥~\s]*(under|over|up to|less than|more than)?\s*\d+(\.\d+)?\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?\s*(-|–|to|\+)?\s*(\d+(\.\d+)?)?\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\+?$/i
const BUCKET_WORDS = /^\s*(short|medium|long|very short|very long|short[- ]form|long[- ]form)\s*$/i

export function isDurationBucket(tagName) {
  return BUCKET.test(tagName) || BUCKET_WORDS.test(tagName)
}

export function up(db) {
  const cats = db.prepare("SELECT id FROM tag_categories WHERE is_system = 0 AND lower(trim(name)) IN ('length', 'video length', 'duration')").all()
  for (const { id } of cats) {
    const tags = db.prepare('SELECT name FROM tags WHERE category_id = ?').all(id)
    if (!tags.every((t) => isDurationBucket(t.name))) continue
    // file_tags and tags cascade from the category (schema FKs); delete explicitly so it also works with foreign_keys off
    db.prepare('DELETE FROM file_tags WHERE tag_id IN (SELECT id FROM tags WHERE category_id = ?)').run(id)
    db.prepare('DELETE FROM tags WHERE category_id = ?').run(id)
    db.prepare('DELETE FROM tag_categories WHERE id = ?').run(id)
  }
}
