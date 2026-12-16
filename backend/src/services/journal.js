// A journal of inverse steps recorded while an agent operation runs, stored with the activity entry so the whole
// operation can be undone (soft deletes, merges, renames, taxonomy and folder edits, settings). Steps are applied in
// reverse order. Only whitelisted tables are touched.
import { lstatSync, renameSync } from 'fs'
import { HttpError } from './errors.js'

const PK = { files: 'id', tags: 'id', tag_categories: 'id', folders: 'id', settings: 'key', moments: 'id', moment_tags: 'id', media_analysis_runs: 'id', analysis_proposals: 'id' }

// Read only what the inverse step would overwrite or delete.
function current(db, step) {
  if (step.k === 'ft_del') {
    return db.prepare('SELECT source, confidence, catalog_run FROM file_tags WHERE file_id = ? AND tag_id = ?')
      .get(step.file_id, step.tag_id)
  }
  if (step.k === 'set' || step.k === 'del') {
    const row = db.prepare(`SELECT * FROM ${step.table} WHERE ${PK[step.table]} = ?`).get(step.id)
    if (!row || step.k === 'del') return row
    return Object.fromEntries(Object.keys(step.cols).map((key) => [key, row[key]]))
  }
}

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
  fileTagRemoved(link) { this.steps.push({ k: 'ft_add', ...link }) }
  renamed(from, to) { this.steps.push({ k: 'rename', from: to, to: from }) } // undo moves it back
  get empty() { return this.steps.length === 0 }
  toJSON() {
    return JSON.stringify(this.steps.slice().reverse().map((s) => ({ ...s, expected: current(this.db, s) ?? null })))
  }
}

// Applies a stored (already reversed) step list. Returns the number of steps applied.
export function applyUndo(db, json) {
  const steps = typeof json === 'string' ? JSON.parse(json) : json
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name))
  for (const s of steps) {
    if (s.k === 'set' || s.k === 'ins' || s.k === 'del') {
      if (!Object.hasOwn(PK, s.table)) throw new HttpError(422, `Cannot undo: unexpected table ${s.table}`)
    }
    // Entries recorded before this check existed carry no expected state and are applied as before.
    if (['set', 'del', 'ft_del'].includes(s.k) && s.expected !== undefined &&
        JSON.stringify(current(db, s) ?? null) !== JSON.stringify(s.expected)) {
      throw new HttpError(409, 'A later change touched this record. Later edits were preserved.')
    }
    if (s.k === 'rename' && (!lstatSync(s.from, { throwIfNoEntry: false })?.isFile() ||
        lstatSync(s.to, { throwIfNoEntry: false }) || db.prepare('SELECT 1 FROM files WHERE filepath = ?').get(s.to))) {
      throw new HttpError(409, 'Cannot undo rename: source missing or destination occupied')
    }
    if (s.k === 'moment_revision') {
      const current = db.prepare('SELECT revision FROM moments WHERE id=?').get(s.id)
      if (current?.revision !== s.revision) throw new HttpError(409, 'This Moment changed after the decision. Later edits were preserved.')
    }
  }

  try {
    for (const s of steps) {
      if (s.k === 'set') {
        const known = cols(s.table)
        const keys = Object.keys(s.cols).filter((c) => known.has(c))
        if (keys.length) db.prepare(`UPDATE ${s.table} SET ${keys.map((c) => `${c} = ?`).join(', ')} WHERE ${PK[s.table]} = ?`).run(...keys.map((c) => s.cols[c]), s.id)
      } else if (s.k === 'ins') {
        const known = cols(s.table)
        const keys = Object.keys(s.row).filter((c) => known.has(c))
        db.prepare(`INSERT INTO ${s.table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((c) => s.row[c]))
      } else if (s.k === 'del') {
        db.prepare(`DELETE FROM ${s.table} WHERE ${PK[s.table]} = ?`).run(s.id)
      } else if (s.k === 'ft_add') {
        db.prepare('INSERT INTO file_tags (file_id, tag_id, source, confidence, catalog_run) VALUES (?, ?, ?, ?, ?)')
          .run(s.file_id, s.tag_id, s.source, s.confidence ?? null, s.catalog_run ?? null)
      } else if (s.k === 'ft_del') {
        db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?').run(s.file_id, s.tag_id)
      }
    }
  } catch (err) {
    if (err.code?.startsWith('SQLITE_CONSTRAINT')) throw new HttpError(409, 'Cannot undo without conflicting with later changes')
    throw err
  }
  for (const s of steps) if (s.k === 'rename') renameSync(s.from, s.to)
  return steps.length
}
