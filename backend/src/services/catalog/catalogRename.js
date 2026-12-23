import { renameSync } from 'node:fs'
import path from 'node:path'
import { getConfig } from '../ai/config.js'
import { HttpError } from '../errors.js'
import { renameTarget } from '../fileMutations.js'
import { recordEvent } from '../history.js'

// A model's suggested name, made safe for a disk shared with Windows and macOS clients. Without extension.
export function cleanName(raw, ext) {
  let name = String(raw ?? '')
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
  if (ext && name.toLowerCase().endsWith(ext.toLowerCase())) name = name.slice(0, -ext.length)
  return name.slice(0, 120).replace(/^[.\s]+|[.\s]+$/g, '')
}

const chosenByPerson = (db, id) =>
  !!db
    .prepare(
      `SELECT 1 FROM file_events WHERE file_id=? AND action='renamed' AND token_id IS NULL
      AND (actor_label IS NULL OR actor_label NOT LIKE '%(agent)') LIMIT 1`,
    )
    .get(id)

// { from, to } or null when the name should stay. A name a person chose is never replaced.
export function planRename(db, file, wanted) {
  if (wanted == null || !getConfig(db).rename || chosenByPerson(db, file.id)) return null
  const ext = path.extname(file.filename)
  const base = cleanName(wanted, ext)
  if (!base || base === path.basename(file.filename, ext)) return null
  for (let n = 1; n < 100; n++) {
    const name = base + (n > 1 ? ' (' + n + ')' : '') + ext
    if (name === file.filename) return null
    try {
      return { from: file.filename, to: renameTarget(db, file, name).name }
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 409) return null
    }
  }
  return null
}

// Moves the file and its record together. Returns a function that moves the file back if the caller's transaction
// fails later, or null when the disk refused (a read-only media folder must not lose the tags).
export function applyRename(db, fileId, name, by) {
  const file = db.prepare('SELECT * FROM files WHERE id=?').get(fileId)
  const { to } = renameTarget(db, file, name)
  try {
    renameSync(file.filepath, to)
  } catch {
    return null
  }
  const back = () => renameSync(to, file.filepath)
  try {
    db.prepare('UPDATE files SET filename=?,filepath=? WHERE id=?').run(name, to, fileId)
    recordEvent(db, fileId, by, 'renamed', { from: file.filename, to: name })
  } catch (err) {
    back()
    throw err
  }
  return back
}

// Names this run gave that nobody has changed since, and whose old name is still free.
export function planNameUndo(db, runId) {
  return db
    .prepare(
      `SELECT i.file_id,i.renamed,f.filename,f.filepath FROM catalog_items i JOIN files f ON f.id=i.file_id
      WHERE i.run_id=? AND i.renamed IS NOT NULL ORDER BY i.file_id`,
    )
    .all(runId)
    .flatMap((f) => {
      const { from, to } = JSON.parse(f.renamed)
      if (f.filename !== to) return []
      try {
        renameTarget(db, f, from)
        return [{ file_id: f.file_id, from: to, to: from }]
      } catch {
        return []
      }
    })
}
