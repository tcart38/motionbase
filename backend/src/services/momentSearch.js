// Moment search. Every moment-level condition (words, tags) must hold for the SAME moment; file-level filters
// (folder, favourites, whole-clip tags, aspect ratio, ...) come from buildFileFilter and only narrow which files
// are considered. Only accepted, undeleted moments are searched; drafts never show up here.
import { HttpError } from './errors.js'
import { keySelect, afterKeys, encodeCursor, decodeCursor, orderBy, sortKeys } from './fileQuery.js'

export const MAX_TERMS = 8
export const PER_FILE = 20

const like = (term) => `%${term.replace(/[\\%_]/g, '\\$&')}%`

// Words the moment must match (each in its title, description, sound cue or one of its tag names).
export function parseTerms(q) {
  const terms = String(q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, MAX_TERMS)
  return terms.map((t) => t.slice(0, 80))
}

// SQL for "this moment (alias m) matches", with params. tagIds: AND across categories, OR within a category.
export function momentConditions(db, { terms = [], tagIds = [] } = {}) {
  const cond = ["m.deleted_at IS NULL", "m.review_state = 'accepted'"], params = []
  for (const t of terms) {
    cond.push(`(m.title LIKE ? ESCAPE '\\' OR m.description LIKE ? ESCAPE '\\' OR m.sound_cue LIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM moment_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.moment_id = m.id AND mt.review_state = 'accepted' AND t.name LIKE ? ESCAPE '\\'))`)
    const l = like(t)
    params.push(l, l, l, l)
  }
  if (tagIds.length) {
    const rows = db.prepare(`SELECT id, category_id FROM tags WHERE id IN (${tagIds.map(() => '?').join(',')})`).all(...tagIds)
    const byCat = new Map()
    for (const r of rows) byCat.set(r.category_id, [...(byCat.get(r.category_id) || []), r.id])
    for (const ids of byCat.values()) {
      cond.push(`EXISTS (SELECT 1 FROM moment_tags mt WHERE mt.moment_id = m.id AND mt.review_state = 'accepted' AND mt.tag_id IN (${ids.map(() => '?').join(',')}))`)
      params.push(...ids)
    }
    if (rows.length < tagIds.length) cond.push('0') // an unknown tag can match nothing
  }
  return { sql: cond.join(' AND '), params }
}

export function parseTagIds(v) {
  const ids = String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(Number)
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new HttpError(400, 'moment_tags must be a comma-separated list of tag ids')
  return [...new Set(ids)]
}

/**
 * files: the file filter ({ where, params } from buildFileFilter). Returns files with their matching moments:
 *   { files: [{ file_id, filename, duration_ms, media_rev, match_count, moments: [...] }], total_files, total_moments, next_cursor }
 * Files are newest first (date added, then id) and paged by cursor.
 */
export function searchMoments(db, { filter, q = '', momentTags = '', limit = 20, cursor = null }) {
  const terms = parseTerms(q), tagIds = parseTagIds(momentTags)
  if (!terms.length && !tagIds.length) throw new HttpError(400, 'Give q (words) and/or moment_tags (tag ids) to search moments')
  const lim = Math.max(1, Math.min(100, parseInt(limit, 10) || 20))
  const mc = momentConditions(db, { terms, tagIds })
  const hit = `EXISTS (SELECT 1 FROM moments m WHERE m.file_id = f.id AND ${mc.sql})`
  const base = `FROM files f WHERE ${filter.where} AND ${hit}`
  const baseParams = [...filter.params, ...mc.params]

  const total_files = db.prepare(`SELECT COUNT(*) n ${base}`).get(...baseParams).n
  const total_moments = db.prepare(`SELECT COUNT(*) n FROM moments m JOIN files f ON f.id = m.file_id WHERE ${filter.where} AND ${mc.sql}`).get(...filter.params, ...mc.params).n

  let afterSql = '', afterParams = []
  if (cursor) {
    const a = afterKeys('date_added', 'desc', decodeCursor(cursor))
    if (!a) throw new HttpError(400, 'Invalid cursor')
    afterSql = ` AND ${a.sql}`; afterParams = a.params
  }
  const rows = db.prepare(`SELECT f.id, f.filename, f.duration, f.media_rev, f.file_type, ${keySelect('date_added', 'desc')} ${base}${afterSql} ORDER BY ${orderBy('date_added', 'desc')} LIMIT ?`)
    .all(...baseParams, ...afterParams, lim + 1)
  const page = rows.slice(0, lim)
  const nKeys = sortKeys('date_added', 'desc').length
  const next_cursor = rows.length > lim ? encodeCursor(Array.from({ length: nKeys }, (_, i) => page.at(-1)[`_k${i}`])) : null

  const files = page.map((f) => {
    const ms = db.prepare(`SELECT m.* FROM moments m WHERE m.file_id = ? AND ${mc.sql} ORDER BY m.start_ms, m.id LIMIT ?`).all(f.id, ...mc.params, PER_FILE)
    const count = db.prepare(`SELECT COUNT(*) n FROM moments m WHERE m.file_id = ? AND ${mc.sql}`).get(f.id, ...mc.params).n
    return {
      file_id: f.id, filename: f.filename, duration_ms: f.duration ? Math.round(f.duration * 1000) : null, media_rev: f.media_rev,
      match_count: count,
      moments: ms.map((m) => compactMoment(db, m, terms, tagIds, f.media_rev)),
    }
  })
  return { files, total_files, total_moments, next_cursor, searched: { words: terms, moment_tags: tagIds, note: 'Words and tags must all match the same moment. Whole-clip tags and other filters narrow the files.' } }
}

// Which words / tags matched, so the UI can say why a moment is in the results.
export function compactMoment(db, m, terms = [], tagIds = [], fileRev) {
  const tags = db.prepare(`SELECT t.id, t.name, c.name AS category FROM moment_tags mt JOIN tags t ON t.id = mt.tag_id JOIN tag_categories c ON c.id = t.category_id
    WHERE mt.moment_id = ? AND mt.review_state = 'accepted' ORDER BY c.name, t.name`).all(m.id)
  const has = (text, t) => text != null && String(text).toLowerCase().includes(t.toLowerCase())
  const fields = new Set(), words = []
  for (const t of terms) {
    const where = []
    if (has(m.title, t)) where.push('title')
    if (has(m.description, t)) where.push('description')
    if (has(m.sound_cue, t)) where.push('sound_cue')
    if (tags.some((g) => has(g.name, t))) where.push('tag')
    if (where.length) { words.push({ word: t, in: where }); where.forEach((w) => fields.add(w)) }
  }
  const tagHits = tags.filter((t) => tagIds.includes(t.id)).map((t) => `${t.category}/${t.name}`)
  return {
    id: m.id, start_ms: m.start_ms, end_ms: m.end_ms, title: m.title, review_state: m.review_state,
    tags: tags.map((t) => `${t.category}/${t.name}`), media_rev: m.media_rev, stale: fileRev != null && m.media_rev !== fileRev,
    matched: { words, tags: tagHits },
  }
}
