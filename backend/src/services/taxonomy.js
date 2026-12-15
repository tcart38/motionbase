import { getTree, getPathMap } from './folders.js'

export function buildTaxonomy(db) {
  const cats = db.prepare('SELECT * FROM tag_categories ORDER BY position IS NULL, position, name COLLATE NOCASE').all()
  const tags = db
    .prepare(
      `
    SELECT t.id, t.category_id, t.name, t.description, COUNT(ft.file_id) AS file_count
    FROM tags t LEFT JOIN file_tags ft ON ft.tag_id = t.id GROUP BY t.id ORDER BY t.position IS NULL, t.position, t.name COLLATE NOCASE
  `,
    )
    .all()
  const pathMap = getPathMap(db)
  const { folders, unfiled_count } = getTree(db)
  return {
    categories: cats.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      selection: c.selection,
      aliases: db
        .prepare(
          'SELECT a.alias,t.name FROM catalog_aliases a JOIN tags t ON a.tag_id=t.id AND t.category_id=a.category_id WHERE a.category_id=?',
        )
        .all(c.id),
      catalog_policy: c.catalog_policy,
      is_system: !!c.is_system, // system categories are read-only for agents
      tags: tags.filter((t) => t.category_id === c.id).map(({ category_id, ...t }) => t),
    })),
    folders: folders.map((f) => ({
      id: f.id,
      parent_id: f.parent_id,
      name: f.name,
      path: pathMap.get(f.id),
      file_count: f.file_count,
      total_count: f.total_count,
    })),
    unfiled_count,
  }
}
