import { Router } from 'express'
import path from 'path'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { getPathMap, ensurePath, getFolder } from '../../services/folders.js'
import { logActivity } from '../../services/activity.js'
import { editTaxonomy, editFolder, getStyleGuide, setStyleGuide } from '../../services/agentOps.js'

const router = Router()

function logCreate(db, req, kind, detail) {
  logActivity(db, { agent: req.agent, action: `taxonomy.create_${kind}`, after: detail })
}

router.post('/categories', (req, res) => {
  const db = getDb()
  const { name, description = null, selection = 'multi' } = req.body || {}
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n) throw new HttpError(400, 'name is required')
  if (!['single', 'multi'].includes(selection)) throw new HttpError(400, "selection must be 'single' or 'multi'")
  let cat = db.prepare('SELECT * FROM tag_categories WHERE name = ? COLLATE NOCASE').get(n)
  if (cat) return res.json({ created: false, category: cat })
  const id = db.prepare('INSERT INTO tag_categories (name, is_system, description, selection) VALUES (?, 0, ?, ?)')
    .run(n, description?.trim?.() || null, selection).lastInsertRowid
  cat = db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(id)
  logCreate(db, req, 'category', { category: cat.name })
  res.status(201).json({ created: true, category: cat })
})

router.post('/tags', (req, res) => {
  const db = getDb()
  const { category_id, category, name, description = null, create_missing = false } = req.body || {}
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n) throw new HttpError(400, 'name is required')
  if (category_id === undefined && !category) throw new HttpError(400, 'category_id or category is required')

  let cat = category_id !== undefined
    ? db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(category_id)
    : db.prepare('SELECT * FROM tag_categories WHERE name = ? COLLATE NOCASE').get(String(category))
  if (!cat && category && create_missing) {
    const id = db.prepare('INSERT INTO tag_categories (name, is_system) VALUES (?, 0)').run(String(category).trim()).lastInsertRowid
    cat = db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(id)
    logCreate(db, req, 'category', { category: cat.name })
  }
  if (!cat) throw new HttpError(404, 'Category not found (pass create_missing: true with a category name to create it)')
  if (cat.is_system) throw new HttpError(403, 'System categories cannot be changed by agents')

  let tag = db.prepare('SELECT * FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(cat.id, n)
  if (tag) return res.json({ created: false, tag: { ...tag, category: cat.name } })
  const id = db.prepare('INSERT INTO tags (category_id, name, description) VALUES (?, ?, ?)')
    .run(cat.id, n, description?.trim?.() || null).lastInsertRowid
  tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(id)
  logCreate(db, req, 'tag', { tag: `${cat.name}/${tag.name}` })
  res.status(201).json({ created: true, tag: { ...tag, category: cat.name } })
})

router.post('/folders', (req, res) => {
  const db = getDb()
  const { path: p, name, parent_id, parent_path } = req.body || {}
  let full = p
  if (full === undefined) {
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'path (or name) is required')
    let parent = ''
    if (parent_id !== undefined && parent_id !== null) {
      const pf = getFolder(db, parent_id)
      if (!pf) throw new HttpError(404, 'Parent folder not found')
      parent = getPathMap(db).get(pf.id)
    } else if (parent_path) parent = String(parent_path)
    full = parent ? `${parent}/${name}` : name
  }
  const { folder, created } = db.transaction(() => ensurePath(db, full))()
  const out = { created: created > 0, folder: { ...folder, path: getPathMap(db).get(folder.id) } }
  if (created) logCreate(db, req, 'folder', { folder: out.folder.path })
  res.status(created ? 201 : 200).json(out)
})

router.post('/taxonomy/edit', (req, res) => res.json(editTaxonomy(getDb(), req.agent, req.body || {})))
router.post('/folders/edit', (req, res) => res.json(editFolder(getDb(), req.agent, req.body || {})))

router.get('/style-guide', (req, res) => res.json({ style_guide: getStyleGuide(getDb()) }))
router.put('/style-guide', (req, res) => res.json(setStyleGuide(getDb(), req.agent, req.body || {})))

export default router
