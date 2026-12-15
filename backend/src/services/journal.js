// A journal of inverse steps recorded while an agent operation runs, stored with the activity entry so the whole
// operation can be undone (soft deletes, merges, renames, taxonomy and folder edits, settings). Steps are applied in
// reverse order. Only whitelisted tables are touched.
import { existsSync, renameSync } from 'fs'
import { HttpError } from './errors.js'

const PK = { files: 'id', tags: 'id', tag_categories: 'id', folders: 'id', settings: 'key', moments: 'id', moment_tags: 'id', media_analysis_runs: 'id', analysis_proposals: 'id' }

export class Journal {
  constructor(db) { this.db = db; this.steps = [] }

  // Call BEFORE changing columns `cols` of a row: remembers their current values.
  set(table, id, cols) {
    const row = this.db.prepare(`SELECT ${cols.join(', ')} FROM ${table} WHERE ${PK[table]} = ?`).get(id)
    if (row) this.steps.push({ k: 'set', table, id, cols: { ...row } })
  }
  // A row was created: undo deletes it.
  created(table, id) { this.steps.push({ k: 'del', table, id }) }
  expectMomentRevision(id, revision) { this.steps.push({ k: 'moment_revision', id, revision }) }
  // Call BEFORE deleting a row: undo re-inserts it with the same id.
  removed(table, id) {
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE ${PK[table]} = ?`).get(id)
    if (row) this.steps.push({ k: 'ins', table, row: { ...row } })
  }
  fileTagAdded(file_id, tag_id) { this.steps.push({ k: 'ft_del', file_id, tag_id }) }
  fileTagRemoved(file_id, tag_id, source = 'user') { this.steps.push({ k: 'ft_add', file_id, tag_id, source }) }
  renamed(from, to) { this.steps.push({ k: 'rename', from: to, to: from }) } // undo moves it back
  get empty() { return this.steps.length === 0 }
  toJSON() { return JSON.stringify(this.steps.slice().reverse()) }
}

// Applies a stored (already reversed) step list. Returns the number of steps applied.
export function applyUndo(db, json) {
  const steps = typeof json === 'string' ? JSON.parse(json) : json
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name))
  let n = 0
  for (const s of steps) {
    if (s.k === 'set' || s.k === 'ins' || s.k === 'del') {
      if (!PK[s.table]) throw new HttpError(422, `Cannot undo: unexpected table ${s.table}`)
    }
    if (s.k === 'moment_revision') {
      const current = db.prepare('SELECT revision FROM moments WHERE id=?').get(s.id)
      if (current?.revision !== s.revision) throw new HttpError(409, 'This Moment changed after the decision. Later edits were preserved.')
    } else if (s.k === 'set') {
      const known = cols(s.table)
      const keys = Object.keys(s.cols).filter((c) => known.has(c))
      if (keys.length) db.prepare(`UPDATE ${s.table} SET ${keys.map((c) => `${c} = ?`).join(', ')} WHERE ${PK[s.table]} = ?`).run(...keys.map((c) => s.cols[c]), s.id)
    } else if (s.k === 'ins') {
      const known = cols(s.table)
      const keys = Object.keys(s.row).filter((c) => known.has(c))
      db.prepare(`INSERT OR REPLACE INTO ${s.table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((c) => s.row[c]))
    } else if (s.k === 'del') {
      db.prepare(`DELETE FROM ${s.table} WHERE ${PK[s.table]} = ?`).run(s.id)
    } else if (s.k === 'ft_add') {
      if (db.prepare('SELECT 1 FROM files WHERE id = ?').get(s.file_id) && db.prepare('SELECT 1 FROM tags WHERE id = ?').get(s.tag_id)) {
        db.prepare('INSERT OR IGNORE INTO file_tags (file_id, tag_id, source) VALUES (?, ?, ?)').run(s.file_id, s.tag_id, s.source)
      }
    } else if (s.k === 'ft_del') {
      db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?').run(s.file_id, s.tag_id)
    } else if (s.k === 'rename') {
      if (existsSync(s.from) && !existsSync(s.to)) renameSync(s.from, s.to)
    } else continue
    n++
  }
  return n
}
