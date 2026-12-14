// Operations beyond tagging that an agent can run through the Agent API / MCP: delete, rename, merge, taxonomy and
// folder edits, style guide. Every one of them
//   - can be previewed (dry_run) and, when destructive, only applies with confirm: true (otherwise it returns the
//     same preview with needs_confirm: true),
//   - is applied all-or-nothing,
//   - is written to the activity log with a journal of inverse steps (see journal.js) so it can be undone.
import { mergeMomentTags, removeMomentTags } from './moments.js'
import { existsSync, renameSync } from 'fs'
import path from 'path'
import { HttpError } from './errors.js'
import { Journal } from './journal.js'
import { logActivity } from './activity.js'
import { recordEvent, actorFromAgent } from './history.js'
import { expandGroups, parseIds } from './groups.js'
import { findByPath, getFolder, getPathMap, descendantIds, renameFolder, moveFolder, deleteFolder } from './folders.js'
import { SOURCE_COLUMNS } from './fileMutations.js'

const ROLLBACK = Symbol('rollback')
const isTrue = (v) => v === true

export function runOp(db, agent, action, { confirm = false, dry_run = false, destructive = false } = {}, fn) {
  if (typeof dry_run !== 'boolean' || (confirm !== undefined && typeof confirm !== 'boolean')) throw new HttpError(400, 'confirm and dry_run must be booleans')
  const needsConfirm = destructive && !isTrue(confirm) && !dry_run
  const preview = dry_run || needsConfirm
  let out
  try {
    db.transaction(() => {
      const journal = new Journal(db)
      const r = fn({ journal, live: !preview, by: actorFromAgent(agent) })
      const activity_id = !preview && !journal.empty
        ? logActivity(db, { agent, action, fileIds: r.fileIds || [], undo: journal, detail: { summary: r.summary } })
        : null
      out = {
        action, applied: !preview, dry_run, needs_confirm: needsConfirm, activity_id,
        ...(needsConfirm ? { message: 'Nothing was changed. This is destructive: review the preview, then repeat the call with confirm: true.' } : {}),
        ...r.summary,
      }
      if (preview) throw ROLLBACK
    })()
  } catch (e) { if (e !== ROLLBACK) throw e }
  return out
}

// ---- files -------------------------------------------------------------------------------------------------

function liveFiles(db, ids) {
  return ids.map((id) => {
    const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
    if (!f || f.deleted_at) throw new HttpError(404, `File ${id} not found`)
    return f
  })
}

export function deleteFiles(db, agent, { file_ids, expand_groups = false, confirm, dry_run = false }) {
  let ids = parseIds(file_ids)
  return runOp(db, agent, 'files.delete', { confirm, dry_run, destructive: true }, ({ journal, by }) => {
    liveFiles(db, ids)
    if (expand_groups) ids = expandGroups(db, ids, { live: true })
    if (ids.length > 500) throw new HttpError(413, 'At most 500 files per request')
    const files = liveFiles(db, ids)
    const stamp = new Date().toISOString()
    for (const f of files) {
      journal.set('files', f.id, ['deleted_at', 'lease_owner', 'lease_until'])
      db.prepare('UPDATE files SET deleted_at = ?, lease_owner = NULL, lease_until = NULL WHERE id = ?').run(stamp, f.id)
      recordEvent(db, f.id, by, 'trashed', { via: 'agent' })
    }
    return {
      fileIds: ids,
      summary: { moved_to_trash: files.length, files: files.map((f) => ({ file_id: f.id, filename: f.filename })), note: 'Soft delete: files stay on disk and can be restored from the Trash or with undo. Agents cannot purge.' },
    }
  })
}

export function renameFile(db, agent, { file_id, filename, dry_run = false }) {
  if (!Number.isInteger(file_id)) throw new HttpError(400, 'file_id must be an integer')
  return runOp(db, agent, 'files.rename', { dry_run }, ({ journal, live, by }) => {
    const [file] = liveFiles(db, [file_id])
    let name = typeof filename === 'string' ? filename.trim() : ''
    if (!name) throw new HttpError(400, 'filename is required')
    if (/[\\/\x00]/.test(name) || name === '.' || name === '..' || name.startsWith('.')) throw new HttpError(400, 'filename cannot contain slashes or start with a dot')
    const ext = path.extname(file.filename)
    if (ext && !path.extname(name)) name += ext // keep the extension when none is given
    if (name.length > 200) throw new HttpError(400, 'filename must be at most 200 characters')
    const to = path.join(path.dirname(file.filepath), name)
    if (to === file.filepath) return { summary: { file_id, filename: name, unchanged: true } }
    if (existsSync(to) || db.prepare('SELECT 1 FROM files WHERE filepath = ?').get(to)) throw new HttpError(409, `A file named "${name}" already exists in that folder`)
    journal.set('files', file.id, ['filename', 'filepath'])
    db.prepare('UPDATE files SET filename = ?, filepath = ? WHERE id = ?').run(name, to, file.id)
    if (live) { renameSync(file.filepath, to); journal.renamed(file.filepath, to) }
    else journal.renamed(file.filepath, to)
    recordEvent(db, file.id, by, 'renamed', { from: file.filename, to: name })
    return { fileIds: [file.id], summary: { file_id, from: file.filename, filename: name } }
  })
}

// Fold duplicates into a keeper: tags (union, keeper's single-select choices win), notes (appended with a header),
// empty source fields, favorite. The merged files go to the Trash. Everything is undoable.
export function mergeFiles(db, agent, { keep_id, merge_ids, confirm, dry_run = false }) {
  if (!Number.isInteger(keep_id)) throw new HttpError(400, 'keep_id must be an integer')
  const mids = parseIds(merge_ids, { max: 50, what: 'merge_ids' })
  if (mids.includes(keep_id)) throw new HttpError(400, 'keep_id cannot also be in merge_ids')
  return runOp(db, agent, 'files.merge', { confirm, dry_run, destructive: true }, ({ journal, by }) => {
    const [keep] = liveFiles(db, [keep_id])
    const others = liveFiles(db, mids)
    const have = new Set(db.prepare('SELECT tag_id FROM file_tags WHERE file_id = ?').all(keep.id).map((r) => r.tag_id))
    const singleCats = new Set(db.prepare(`
      SELECT DISTINCT t.category_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id
      WHERE ft.file_id = ? AND c.selection = 'single'`).all(keep.id).map((r) => r.category_id))
    const added = [], skipped = []
    const fill = {}
    let notes = keep.notes || ''
    let favorite = !!keep.is_favorite
    for (const o of others) {
      for (const t of db.prepare(`
        SELECT ft.tag_id, ft.source, t.name, t.category_id, c.name AS category, c.selection, c.is_system FROM file_tags ft
        JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id WHERE ft.file_id = ?`).all(o.id)) {
        if (have.has(t.tag_id) || t.is_system) continue
        if (t.selection === 'single' && singleCats.has(t.category_id)) { skipped.push(`${t.category}/${t.name}`); continue }
        db.prepare('INSERT OR IGNORE INTO file_tags (file_id, tag_id, source) VALUES (?, ?, ?)').run(keep.id, t.tag_id, t.source)
        journal.fileTagAdded(keep.id, t.tag_id)
        have.add(t.tag_id)
        if (t.selection === 'single') singleCats.add(t.category_id)
        added.push(`${t.category}/${t.name}`)
      }
      if (o.notes && o.notes.trim() && !notes.includes(o.notes.trim())) notes += `${notes ? '\n\n' : ''}Merged from "${o.filename}" (#${o.id}):\n${o.notes.trim()}`
      for (const col of SOURCE_COLUMNS) if ((keep[col] == null || keep[col] === '') && !(col in fill) && o[col]) fill[col] = o[col]
      if (o.is_favorite) favorite = true
      if (!keep.folder_id && o.folder_id && !('folder_id' in fill)) fill.folder_id = o.folder_id
    }
    const set = { ...fill }
    if (notes !== (keep.notes || '')) set.notes = notes
    if (favorite !== !!keep.is_favorite) set.is_favorite = 1
    const cols = Object.keys(set)
    if (cols.length) {
      journal.set('files', keep.id, cols)
      db.prepare(`UPDATE files SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => set[c]), keep.id)
    }
    const stamp = new Date().toISOString()
    for (const o of others) {
      journal.set('files', o.id, ['deleted_at', 'lease_owner', 'lease_until'])
      db.prepare('UPDATE files SET deleted_at = ?, lease_owner = NULL, lease_until = NULL WHERE id = ?').run(stamp, o.id)
      recordEvent(db, o.id, by, 'trashed', { via: 'agent', merged_into: keep.id })
    }
    recordEvent(db, keep.id, by, 'merged', { merged: others.map((o) => ({ id: o.id, filename: o.filename })), tags_added: added })
    return {
      fileIds: [keep.id, ...mids],
      summary: {
        kept: { file_id: keep.id, filename: keep.filename },
        merged_to_trash: others.map((o) => ({ file_id: o.id, filename: o.filename })),
        tags_added: added, tags_skipped_single_select: skipped,
        fields_filled: cols.filter((c) => c !== 'notes' && c !== 'is_favorite'), notes_appended: 'notes' in set,
      },
    }
  })
}

// ---- taxonomy ----------------------------------------------------------------------------------------------------

const nameOf = (v, what) => { const n = typeof v === 'string' ? v.trim() : ''; if (!n) throw new HttpError(400, `${what} is required`); return n }

function cat(db, ref, { allowSystem = false } = {}) {
  const c = typeof ref === 'number' ? db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(ref)
    : db.prepare('SELECT * FROM tag_categories WHERE name = ? COLLATE NOCASE').get(nameOf(ref, 'category'))
  if (!c) throw new HttpError(404, `Category "${ref}" not found`)
  if (c.is_system && !allowSystem) throw new HttpError(403, `Category "${c.name}" is system-managed and cannot be changed by agents`)
  return c
}
function tag(db, c, ref) {
  const t = typeof ref === 'number' ? db.prepare('SELECT * FROM tags WHERE id = ? AND category_id = ?').get(ref, c.id)
    : db.prepare('SELECT * FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(c.id, nameOf(ref, 'tag'))
  if (!t) throw new HttpError(404, `Tag "${ref}" not found in category "${c.name}"`)
  return t
}
const tagFiles = (db, tagId) => db.prepare('SELECT file_id, source FROM file_tags WHERE tag_id = ?').all(tagId)

// Files that would hold more than one tag of a single-select category after tags `ids` are all in it.
function singleConflicts(db, categoryId, incomingTagIds) {
  const ph = incomingTagIds.map(() => '?').join(',') || 'NULL'
  return db.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT ft.file_id FROM file_tags ft WHERE ft.tag_id IN (${ph}) OR ft.tag_id IN (SELECT id FROM tags WHERE category_id = ?)
      GROUP BY ft.file_id HAVING COUNT(DISTINCT ft.tag_id) > 1)`).get(...incomingTagIds, categoryId).n
}

function mergeTagInto(db, journal, src, dst) {
  let moved = 0
  for (const { file_id, source } of tagFiles(db, src.id)) {
    if (!db.prepare('SELECT 1 FROM file_tags WHERE file_id = ? AND tag_id = ?').get(file_id, dst.id)) {
      db.prepare('INSERT INTO file_tags (file_id, tag_id, source) VALUES (?, ?, ?)').run(file_id, dst.id, source)
      journal.fileTagAdded(file_id, dst.id)
      moved++
    }
    db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?').run(file_id, src.id)
    journal.fileTagRemoved(file_id, src.id, source)
  }
  mergeMomentTags(db, journal, src.id, dst.id)
  journal.removed('tags', src.id)
  db.prepare('DELETE FROM tags WHERE id = ?').run(src.id)
  return moved
}

function deleteTagRow(db, journal, t) {
  const files = tagFiles(db, t.id)
  for (const { file_id, source } of files) { db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?').run(file_id, t.id); journal.fileTagRemoved(file_id, t.id, source) }
  removeMomentTags(db, journal, t.id)
  journal.removed('tags', t.id)
  db.prepare('DELETE FROM tags WHERE id = ?').run(t.id)
  return files.length
}

function checkSingleMove(db, target, tagIds) {
  if (target.selection !== 'single') return
  const n = singleConflicts(db, target.id, tagIds)
  if (n) throw new HttpError(422, `Category "${target.name}" is single-select and ${n} file(s) would end up with more than one of its tags. Merge or retag those first.`)
}

export const TAXONOMY_ACTIONS = [
  'rename_category', 'update_category', 'rename_tag', 'update_tag', 'move_tag', 'merge_tags', 'merge_categories',
  'delete_tag', 'delete_category', 'reorder_categories', 'reorder_tags',
]
const DESTRUCTIVE = new Set(['merge_tags', 'merge_categories', 'delete_tag', 'delete_category'])

// body: { action, category, tag, new_name, description, selection, to_category, into_category, into_tag, order, confirm, dry_run }
export function editTaxonomy(db, agent, body) {
  const { action, confirm, dry_run = false } = body || {}
  if (!TAXONOMY_ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${TAXONOMY_ACTIONS.join(', ')}`)
  return runOp(db, agent, `taxonomy.${action}`, { confirm, dry_run, destructive: DESTRUCTIVE.has(action) }, ({ journal }) => {
    const unique = (fn) => { try { return fn() } catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A category or tag with that name already exists (use a merge action to combine them)'); throw e } }
    switch (action) {
      case 'rename_category': {
        const c = cat(db, body.category); const n = nameOf(body.new_name, 'new_name')
        journal.set('tag_categories', c.id, ['name'])
        unique(() => db.prepare('UPDATE tag_categories SET name = ? WHERE id = ?').run(n, c.id))
        return { summary: { category: c.name, renamed_to: n } }
      }
      case 'update_category': {
        const c = cat(db, body.category)
        const sets = {}
        if (body.description !== undefined) sets.description = body.description?.trim?.() || null
        if (body.selection !== undefined) {
          if (!['single', 'multi'].includes(body.selection)) throw new HttpError(400, "selection must be 'single' or 'multi'")
          if (body.selection === 'single' && c.selection !== 'single') {
            const n = singleConflicts(db, c.id, [])
            if (n) throw new HttpError(422, `${n} file(s) have more than one tag in "${c.name}"; fix those before making it single-select`)
          }
          sets.selection = body.selection
        }
        const cols = Object.keys(sets)
        if (!cols.length) throw new HttpError(400, 'Give description and/or selection')
        journal.set('tag_categories', c.id, cols)
        db.prepare(`UPDATE tag_categories SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => sets[k]), c.id)
        return { summary: { category: c.name, updated: sets } }
      }
      case 'rename_tag': {
        const c = cat(db, body.category), t = tag(db, c, body.tag), n = nameOf(body.new_name, 'new_name')
        journal.set('tags', t.id, ['name'])
        unique(() => db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(n, t.id))
        return { summary: { category: c.name, tag: t.name, renamed_to: n } }
      }
      case 'update_tag': {
        const c = cat(db, body.category), t = tag(db, c, body.tag)
        if (body.description === undefined) throw new HttpError(400, 'description is required')
        journal.set('tags', t.id, ['description'])
        db.prepare('UPDATE tags SET description = ? WHERE id = ?').run(body.description?.trim?.() || null, t.id)
        return { summary: { category: c.name, tag: t.name, description: body.description } }
      }
      case 'move_tag': {
        const c = cat(db, body.category), t = tag(db, c, body.tag), to = cat(db, body.to_category)
        if (to.id === c.id) throw new HttpError(400, 'Tag is already in that category')
        if (db.prepare('SELECT 1 FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(to.id, t.name)) {
          throw new HttpError(409, `"${to.name}" already has a tag "${t.name}"; use merge_tags to combine them`)
        }
        checkSingleMove(db, to, [t.id])
        journal.set('tags', t.id, ['category_id', 'position'])
        db.prepare('UPDATE tags SET category_id = ?, position = NULL WHERE id = ?').run(to.id, t.id)
        return { summary: { tag: t.name, from_category: c.name, to_category: to.name, files: tagFiles(db, t.id).length } }
      }
      case 'merge_tags': {
        const c = cat(db, body.category), s = tag(db, c, body.tag)
        const dc = body.into_category !== undefined ? cat(db, body.into_category) : c
        const d = tag(db, dc, body.into_tag)
        if (d.id === s.id) throw new HttpError(400, 'Source and target are the same tag')
        if (dc.id !== c.id) checkSingleMove(db, dc, [s.id])
        const files = tagFiles(db, s.id).length
        mergeTagInto(db, journal, s, d)
        return { summary: { merged: `${c.name}/${s.name}`, into: `${dc.name}/${d.name}`, files_affected: files } }
      }
      case 'merge_categories': {
        const c = cat(db, body.category), d = cat(db, body.into_category)
        if (c.id === d.id) throw new HttpError(400, 'Source and target are the same category')
        const tags = db.prepare('SELECT * FROM tags WHERE category_id = ?').all(c.id)
        const moving = tags.filter((t) => !db.prepare('SELECT 1 FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(d.id, t.name))
        checkSingleMove(db, d, tags.map((t) => t.id))
        let merged = 0, moved = 0
        for (const t of tags) {
          const same = db.prepare('SELECT * FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(d.id, t.name)
          if (same) { mergeTagInto(db, journal, t, same); merged++ }
          else { journal.set('tags', t.id, ['category_id', 'position']); db.prepare('UPDATE tags SET category_id = ?, position = NULL WHERE id = ?').run(d.id, t.id); moved++ }
        }
        journal.removed('tag_categories', c.id)
        db.prepare('DELETE FROM tag_categories WHERE id = ?').run(c.id)
        return { summary: { merged_category: c.name, into: d.name, tags_moved: moved, tags_merged: merged, tags_total: tags.length, would_move: moving.length } }
      }
      case 'delete_tag': {
        const c = cat(db, body.category), t = tag(db, c, body.tag)
        const files = deleteTagRow(db, journal, t)
        return { summary: { deleted: `${c.name}/${t.name}`, files_untagged: files } }
      }
      case 'delete_category': {
        const c = cat(db, body.category)
        const tags = db.prepare('SELECT * FROM tags WHERE category_id = ?').all(c.id)
        const affected = db.prepare('SELECT COUNT(DISTINCT ft.file_id) n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.category_id = ?').get(c.id).n
        for (const t of tags) deleteTagRow(db, journal, t)
        journal.removed('tag_categories', c.id)
        db.prepare('DELETE FROM tag_categories WHERE id = ?').run(c.id)
        return { summary: { deleted_category: c.name, tags_deleted: tags.map((t) => t.name), files_affected: affected } }
      }
      case 'reorder_categories': {
        if (!Array.isArray(body.order) || !body.order.length) throw new HttpError(400, 'order must be a non-empty array of category names')
        const cats = body.order.map((n) => cat(db, n, { allowSystem: true }))
        if (new Set(cats.map((c) => c.id)).size !== cats.length) throw new HttpError(400, 'order lists a category twice')
        cats.forEach((c, i) => { journal.set('tag_categories', c.id, ['position']); db.prepare('UPDATE tag_categories SET position = ? WHERE id = ?').run(i, c.id) })
        return { summary: { order: cats.map((c) => c.name), note: 'Categories not listed come after, alphabetically.' } }
      }
      case 'reorder_tags': {
        const c = cat(db, body.category)
        if (!Array.isArray(body.order) || !body.order.length) throw new HttpError(400, 'order must be a non-empty array of tag names')
        const tags = body.order.map((n) => tag(db, c, n))
        if (new Set(tags.map((t) => t.id)).size !== tags.length) throw new HttpError(400, 'order lists a tag twice')
        tags.forEach((t, i) => { journal.set('tags', t.id, ['position']); db.prepare('UPDATE tags SET position = ? WHERE id = ?').run(i, t.id) })
        return { summary: { category: c.name, order: tags.map((t) => t.name) } }
      }
    }
  })
}

// ---- folders -----------------------------------------------------------------------------------------------------

function folder(db, ref, what = 'folder') {
  const f = typeof ref === 'number' ? getFolder(db, ref) : findByPath(db, nameOf(ref, what))
  if (!f) throw new HttpError(404, `Folder "${ref}" not found`)
  return f
}

export const FOLDER_ACTIONS = ['rename', 'move', 'delete']

// body: { action, folder (id|path), new_name, to (id|path|null = top level), position, confirm, dry_run }
export function editFolder(db, agent, body) {
  const { action, confirm, dry_run = false } = body || {}
  if (!FOLDER_ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${FOLDER_ACTIONS.join(', ')}`)
  return runOp(db, agent, `folder.${action}`, { confirm, dry_run, destructive: action === 'delete' }, ({ journal }) => {
    const f = folder(db, body.folder)
    const before = getPathMap(db).get(f.id)
    if (action === 'rename') {
      journal.set('folders', f.id, ['name'])
      renameFolder(db, f.id, body.new_name)
      return { summary: { folder: before, renamed_to: getPathMap(db).get(f.id) } }
    }
    if (action === 'move') {
      let parent = null
      if (body.to !== undefined && body.to !== null && body.to !== '') parent = folder(db, body.to, 'to').id
      journal.set('folders', f.id, ['parent_id', 'position'])
      moveFolder(db, f.id, parent, body.position)
      return { summary: { folder: before, moved_to: getPathMap(db).get(f.id) } }
    }
    // delete: media is never deleted, child folders and files move up one level
    const children = db.prepare('SELECT id FROM folders WHERE parent_id = ?').all(f.id)
    for (const c of children) journal.set('folders', c.id, ['parent_id', 'name', 'position'])
    const files = db.prepare('SELECT id FROM files WHERE folder_id = ?').all(f.id)
    for (const x of files) journal.set('files', x.id, ['folder_id'])
    journal.removed('folders', f.id)
    const r = deleteFolder(db, f.id)
    return { summary: { deleted_folder: before, ...r, note: 'No media is deleted; contents move up one level.' } }
  })
}

// ---- settings: style guide ----------------------------------------------------------------------------------------

export const STYLE_KEY = 'style_guide'
export const getStyleGuide = (db) => db.prepare('SELECT value FROM settings WHERE key = ?').get(STYLE_KEY)?.value ?? ''

export function setStyleGuide(db, agent, { text, mode = 'replace', dry_run = false }) {
  if (typeof text !== 'string') throw new HttpError(400, 'text must be a string')
  if (!['replace', 'append'].includes(mode)) throw new HttpError(400, 'mode must be replace or append')
  return runOp(db, agent, 'style_guide.set', { dry_run }, ({ journal }) => {
    const old = getStyleGuide(db)
    const next = mode === 'append' ? `${old}${old && text ? '\n\n' : ''}${text}` : text
    if (next.length > 20000) throw new HttpError(400, 'The style guide must be at most 20000 characters')
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(STYLE_KEY)) journal.set('settings', STYLE_KEY, ['value'])
    else journal.created('settings', STYLE_KEY)
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(STYLE_KEY, next)
    return { summary: { characters: next.length, style_guide: next } }
  })
}
