import { HttpError } from './errors.js'

const contains = (text) => `%${text.trim().replace(/[!%_]/g, '!$&')}%`

const UNTAGGED_SQL = `NOT EXISTS (
        SELECT 1 FROM file_tags ft
        JOIN tags t ON t.id = ft.tag_id
        JOIN tag_categories c ON c.id = t.category_id
        WHERE ft.file_id = f.id AND c.is_system = 0
      )`

export const SORT_COLUMNS = { date_added: 'f.date_added', filename: 'f.filename', duration: 'f.duration' }

// An AI result at the current revision that waits for a person to accept or decline its suggestions.
export const AI_REVIEW_SQL = `EXISTS (SELECT 1 FROM catalog_items i JOIN catalog_runs r ON r.id = i.run_id
        WHERE i.state = 'review' AND i.file_id = f.id AND i.revision = f.media_rev AND r.state != 'undone')`
export const TO_REVIEW_SQL = `(f.reviewed_at IS NULL OR ${AI_REVIEW_SQL})`

const UPLOADER_NAME = '(SELECT u.display_name FROM users u WHERE u.id = f.uploaded_by)'

// ---- deterministic ordering ---------------------------------------------------------------------------------
// Every list order ends in the file id, so equal timestamps / names / durations still give each file one fixed
// position. The same key list drives ORDER BY, keyset ("after this row") paging and neighbour lookup, so the
// three always agree. Keys are { expr, dir } over the alias `f`.
export function sortKeys(sort, order) {
  const dir = order === 'asc' ? 'ASC' : 'DESC'
  if (sort === 'group') return [{ expr: 'f.group_position IS NULL', dir: 'ASC' }, { expr: 'f.group_position', dir: 'ASC' }, { expr: 'f.id', dir: 'ASC' }]
  // uploader: ordered by the uploader's display name, unknown uploaders always last
  if (sort === 'uploader') return [{ expr: `${UPLOADER_NAME} IS NULL`, dir: 'ASC' }, { expr: `${UPLOADER_NAME} COLLATE NOCASE`, dir }, { expr: 'f.id', dir }]
  return [{ expr: SORT_COLUMNS[sort] || 'f.date_added', dir }, { expr: 'f.id', dir }]
}

// ORDER BY expression for a sort key. Unknown keys fall back to date_added.
export function orderBy(sort, order) {
  return sortKeys(sort, order).map((k) => `${k.expr} ${k.dir}`).join(', ')
}

// Extra select columns carrying a row's key values (_k0, _k1, ...), used to build the next-page cursor.
export const keySelect = (sort, order) => sortKeys(sort, order).map((k, i) => `${k.expr} AS _k${i}`).join(', ')

// "Strictly after the row with these key values", NULL-aware (SQLite sorts NULL first ascending, last descending).
// Returns { sql, params }, or null when the values do not fit the keys.
export function afterKeys(sort, order, values) {
  const keys = sortKeys(sort, order).map((k) => ({ ...k, expr: `(${k.expr})` }))
  if (!Array.isArray(values) || values.length !== keys.length) return null
  const terms = [], params = []
  keys.forEach((k, i) => {
    const v = values[i]
    const parts = [], p = []
    for (let j = 0; j < i; j++) { parts.push(`${keys[j].expr} IS ?`); p.push(values[j]) }
    let cmp, cp = []
    if (v === null) cmp = k.dir === 'ASC' ? `${k.expr} IS NOT NULL` : null          // nothing sorts after NULL when descending
    else if (k.dir === 'ASC') { cmp = `${k.expr} > ?`; cp = [v] }
    else { cmp = `(${k.expr} < ? OR ${k.expr} IS NULL)`; cp = [v] }
    if (cmp) { terms.push(`(${[...parts, cmp].join(' AND ')})`); params.push(...p, ...cp) }
  })
  return { sql: `(${terms.join(' OR ')})`, params }
}

export const encodeCursor = (values) => Buffer.from(JSON.stringify(values)).toString('base64url')
export function decodeCursor(c) {
  try { const v = JSON.parse(Buffer.from(String(c), 'base64url').toString()); return Array.isArray(v) ? v : null } catch { return null }
}

// Shared WHERE-clause builder for the file list and the filter-aware "next file" lookup.
// Tag filtering is AND-across-categories, OR-within-category.
export function buildFileFilter(db, { view = 'all', tags = '', search = '', favorites = '', untagged = '', folder = '', subfolders = '', status = '', source = '', trash = '', uploader = '', group = '', hasSource = '', durationMin = '', durationMax = '', sourcePostId = '' } = {}) {
  const parts = tags === '' ? [] : Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(',') : [tags]
  if (tags !== '' && (!parts.length || parts.some((v) =>
    !(typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v.trim()))) ||
    !Number.isSafeInteger(Number(v)) || Number(v) <= 0))) {
    throw new HttpError(400, 'Tag filters must contain positive integer IDs')
  }
  const tagIds = [...new Set(parts.map(Number))]
  const tagConditions = []
  const tagParams = []

  if (tagIds.length > 0) {
    const tagRows = db.prepare(
      `SELECT t.id, t.category_id FROM tags t WHERE t.id IN (${tagIds.map(() => '?').join(',')})`
    ).all(...tagIds)

    if (tagRows.length !== tagIds.length) throw new HttpError(400, 'One or more filter tags no longer exist')
    const byCategory = {}
    for (const t of tagRows) {
      ;(byCategory[t.category_id] = byCategory[t.category_id] || []).push(t.id)
    }

    for (const catTagIds of Object.values(byCategory)) {
      tagConditions.push(
        `EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id AND ft.tag_id IN (${catTagIds.map(() => '?').join(',')}))`
      )
      tagParams.push(...catTagIds)
    }
  }

  // Free text matches the file name, notes, description and original uploader; with Moments on, also the
  // titles / descriptions / sound cues of the file's accepted moments (any one of them: this is a file search).
  const preParams = []
  let searchSql = null
  if (search.trim()) {
    const like = contains(search)
    const momentsOn = db.prepare("SELECT value FROM settings WHERE key = 'moments_enabled'").get()?.value === 'true'
    searchSql = `(f.filename LIKE ? ESCAPE '!' OR f.notes LIKE ? ESCAPE '!' OR f.description LIKE ? ESCAPE '!' OR f.uploader_name LIKE ? ESCAPE '!' OR
      (SELECT ai_description FROM current_descriptions WHERE file_id=f.id AND revision=f.media_rev ORDER BY run_id DESC LIMIT 1) LIKE ? ESCAPE '!' OR
      EXISTS (SELECT 1 FROM transcripts s WHERE s.file_id=f.id AND s.media_rev=f.media_rev AND s.text LIKE ? ESCAPE '!')${momentsOn
      ? " OR EXISTS (SELECT 1 FROM moments m WHERE m.file_id = f.id AND m.deleted_at IS NULL AND m.review_state = 'accepted' AND (m.title LIKE ? ESCAPE '!' OR m.description LIKE ? ESCAPE '!' OR m.sound_cue LIKE ? ESCAPE '!'))" : ''})`
    preParams.push(like, like, like, like, like, like, ...(momentsOn ? [like, like, like] : []))
  }

  // folder=none -> unfiled; folder=<id> -> that folder (plus descendants with subfolders=1)
  let folderCondition = null
  const folderParams = []
  if (folder === 'none') {
    folderCondition = 'f.folder_id IS NULL'
  } else if (folder !== '' && folder != null && Number.isInteger(Number(folder))) {
    if (subfolders === '1' || subfolders === 1 || subfolders === true) {
      folderCondition = `f.folder_id IN (
        WITH RECURSIVE d(id) AS (
          SELECT id FROM folders WHERE id = ?
          UNION ALL SELECT x.id FROM folders x JOIN d ON x.parent_id = d.id
        ) SELECT id FROM d)`
    } else {
      folderCondition = 'f.folder_id = ?'
    }
    folderParams.push(Number(folder))
  }

  // uploader=none -> unknown uploader (before accounts, scanned, or login off); uploader=<userId>
  let uploaderCondition = null
  const uploaderParams = []
  // uploader=<text> -> the original author set by an agent (uploader_name) or the account's name contains the text
  if (uploader === 'none') {
    uploaderCondition = 'f.uploaded_by IS NULL AND f.uploader_name IS NULL'
  } else if (uploader !== '' && uploader != null && Number.isInteger(Number(uploader))) {
    uploaderCondition = 'f.uploaded_by = ?'
    uploaderParams.push(Number(uploader))
  } else if (typeof uploader === 'string' && uploader.trim()) {
    const like = contains(uploader)
    uploaderCondition = `(f.uploader_name LIKE ? ESCAPE '!' OR ${UPLOADER_NAME} LIKE ? ESCAPE '!')`
    uploaderParams.push(like, like)
  }

  // Source / duration filters (agent API). hasSource: has a source URL or a source post id.
  const extra = []
  const wantSource = hasSource === true || ['1', 'true'].includes(String(hasSource))
  const wantNoSource = hasSource === false || ['0', 'false'].includes(String(hasSource))
  const HAS = "(NULLIF(TRIM(f.source_url), '') IS NOT NULL OR NULLIF(TRIM(f.source_post_id), '') IS NOT NULL)"
  if (wantSource) extra.push(HAS)
  else if (wantNoSource) extra.push(`NOT ${HAS}`)
  if (sourcePostId !== '' && sourcePostId != null) { extra.push('f.source_post_id = ?'); uploaderParams.push(String(sourcePostId)) }
  // Non-numeric bounds are ignored. A duration filter excludes files with no known duration (images).
  const dMin = durationMin === '' || durationMin == null ? NaN : Number(durationMin)
  const dMax = durationMax === '' || durationMax == null ? NaN : Number(durationMax)
  if (Number.isFinite(dMin)) { extra.push('f.duration >= ?'); uploaderParams.push(dMin) }
  if (Number.isFinite(dMax)) { extra.push('f.duration <= ?'); uploaderParams.push(dMax) }

  // "Untagged" ignores the auto-applied Aspect Ratio category (is_system = 1) —
  // a file with only its aspect ratio tag still counts as having no real tags.
  const untaggedCondition = untagged === '1' ? UNTAGGED_SQL : null

  // Review status (used by the agent API)
  const STATUS = {
    pending: 'f.reviewed_at IS NULL AND f.agent_reviewed_at IS NULL',
    needs_review: 'f.agent_reviewed_at IS NOT NULL AND f.reviewed_at IS NULL',
    agent_reviewed: 'f.agent_reviewed_at IS NOT NULL',
    reviewed: 'f.reviewed_at IS NOT NULL',
    flagged: 'f.flagged_at IS NOT NULL',
    ai_suggestions: `(${AI_REVIEW_SQL} OR (f.agent_reviewed_at IS NOT NULL AND f.reviewed_at IS NULL))`,
  }
  const statusCondition = STATUS[status] || null

  // group=<id> -> the members of that media group
  const groupId = group !== '' && group != null && Number.isInteger(Number(group)) ? Number(group) : null

  const where = [
    'f.is_missing = 0',
    groupId != null ? 'f.group_id = ?' : null,
    trash === '1' || trash === 1 || trash === true ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL',
    view === 'inbox' ? TO_REVIEW_SQL : null,
    favorites === '1' ? 'f.is_favorite = 1' : null,
    searchSql,
    folderCondition,
    uploaderCondition,
    ...extra,
    untaggedCondition,
    status === 'untagged' ? UNTAGGED_SQL : null,
    statusCondition,
    source === 'agent' ? "EXISTS (SELECT 1 FROM file_tags ag WHERE ag.file_id = f.id AND ag.source = 'agent')" : null,
    ...tagConditions,
  ].filter(Boolean).join(' AND ')

  return { where, params: [...(groupId != null ? [groupId] : []), ...preParams, ...folderParams, ...uploaderParams, ...tagParams] }
}

// Attach full tag objects (`tags`) to each file row. Returns new objects.
export function attachTags(db, rows) {
  const fileIds = rows.map((r) => r.id)
  const tagsByFile = {}
  if (fileIds.length > 0) {
    const tagData = db.prepare(`
      SELECT ft.file_id, ft.source, ft.confidence, t.id, t.name, t.category_id, c.name AS category_name
      FROM file_tags ft
      JOIN tags t ON t.id = ft.tag_id
      JOIN tag_categories c ON c.id = t.category_id
      WHERE ft.file_id IN (${fileIds.map(() => '?').join(',')})
      ORDER BY c.name, t.name
    `).all(...fileIds)

    for (const t of tagData) {
      ;(tagsByFile[t.file_id] = tagsByFile[t.file_id] || []).push({
        id: t.id, name: t.name, category_id: t.category_id, category_name: t.category_name, source: t.source, confidence:t.confidence,
      })
    }
  }
  const uploaders = uploadersFor(db, rows)
  const groups = groupInfoFor(db, rows)
  return rows.map((r) => ({
    ...r, tags: tagsByFile[r.id] || [],
    group_title: r.group_id ? groups.get(r.group_id)?.title ?? null : null,
    group_size: r.group_id ? groups.get(r.group_id)?.size ?? 0 : null,
    uploader: r.uploaded_by ? uploaders.get(r.uploaded_by) ?? null : null,
  }))
}

export function getFileWithTags(db, id) {
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
  if (!file) return null
  file.ai_description=db.prepare('SELECT ai_description FROM current_descriptions WHERE file_id=? AND revision=? ORDER BY run_id DESC LIMIT 1').get(file.id,file.media_rev)?.ai_description ?? null
  return attachTags(db, [file])[0]
}

// Map userId -> { id, display_name, username } for the uploaders of these file rows.
export function uploadersFor(db, rows) {
  const ids = [...new Set(rows.map((r) => r.uploaded_by).filter(Boolean))]
  if (!ids.length) return new Map()
  return new Map(db.prepare(
    `SELECT id, display_name, username FROM users WHERE id IN (${ids.map(() => '?').join(',')})`
  ).all(...ids).map((u) => [u.id, u]))
}

// Group fields for file rows: Map groupId -> { title, size (live members) }
export function groupInfoFor(db, rows) {
  const gids = [...new Set(rows.map((r) => r.group_id).filter(Boolean))]
  if (!gids.length) return new Map()
  const ph = gids.map(() => '?').join(',')
  const titles = new Map(db.prepare(`SELECT id, title FROM media_groups WHERE id IN (${ph})`).all(...gids).map((g) => [g.id, g.title]))
  const sizes = new Map(db.prepare(
    `SELECT group_id, COUNT(*) AS n FROM files WHERE group_id IN (${ph}) AND deleted_at IS NULL AND is_missing = 0 GROUP BY group_id`
  ).all(...gids).map((r) => [r.group_id, r.n]))
  return new Map(gids.map((g) => [g, { title: titles.get(g) ?? null, size: sizes.get(g) ?? 0 }]))
}

// Library collapse: a group counts as ONE entry, represented by its first matching member
// (ORDER BY group_position, id), when ANY member matches the filters. Same params as `where`.
export function collapsedSource(db, where) {
  if (!db.prepare('SELECT 1 FROM files WHERE group_id IS NOT NULL LIMIT 1').get()) return null
  return {
    with: `WITH matched AS (SELECT f.id, f.group_id, f.group_position FROM files f WHERE ${where}),
      ranked AS (SELECT id, ROW_NUMBER() OVER (PARTITION BY group_id ORDER BY group_position IS NULL, group_position, id) AS rn
        FROM matched WHERE group_id IS NOT NULL)`,
    from: `files f WHERE f.id IN (SELECT id FROM matched WHERE group_id IS NULL UNION ALL SELECT id FROM ranked WHERE rn = 1)`,
  }
}
