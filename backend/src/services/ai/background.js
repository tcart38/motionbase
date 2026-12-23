// Fills in transcripts and scene cuts for videos that do not have them, newest first, one at a time.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getDb } from '../../db/index.js'
import { detectBackend, getTranscript } from '../transcribe.js'
import { getConfig } from './config.js'

const exec = promisify(execFile)
export const hooks = { run: (args) => exec('ffmpeg', args, { timeout: 1800000, maxBuffer: 32 * 1024 * 1024 }) }
const skip = new Set() // "kind:id:rev" that failed since the last start

const inflight = new Map()
export async function getCuts(db, file) {
  const row = db.prepare('SELECT cuts_json FROM scene_cuts WHERE file_id=? AND media_rev=?').get(file.id, file.media_rev)
  if (row) return JSON.parse(row.cuts_json)
  if (!inflight.has(file.id)) {
    inflight.set(file.id, (async () => {
      const { stderr } = await hooks.run(['-nostdin', '-hide_banner', '-threads', '2', '-i', file.filepath, '-an', '-sn', '-vf', "scale=320:-2,select='gt(scene,0.3)',showinfo", '-f', 'null', '-'])
      const cuts = [...String(stderr).matchAll(/pts_time:([\d.]+)/g)].map((m) => Math.round(Number(m[1]) * 1000)).slice(0, 2000)
      db.prepare('INSERT OR REPLACE INTO scene_cuts(file_id,media_rev,cuts_json) VALUES(?,?,?)').run(file.id, file.media_rev, JSON.stringify(cuts))
      return cuts
    })().finally(() => inflight.delete(file.id)))
  }
  return inflight.get(file.id)
}

const TODO = {
  transcript: "NOT EXISTS(SELECT 1 FROM transcripts t WHERE t.file_id=f.id AND t.media_rev=f.media_rev)",
  cuts: "NOT EXISTS(SELECT 1 FROM scene_cuts t WHERE t.file_id=f.id AND t.media_rev=f.media_rev)",
}
const LIVE = "FROM files f WHERE f.file_type='video' AND f.is_missing=0 AND f.deleted_at IS NULL"

export async function backgroundStatus(db) {
  return {
    videos: db.prepare(`SELECT count(*) n ${LIVE}`).get().n,
    without_transcript: db.prepare(`SELECT count(*) n ${LIVE} AND ${TODO.transcript}`).get().n,
    can_transcribe: !!(await detectBackend()),
  }
}

export async function backgroundOne(db = getDb()) {
  if (!getConfig(db).background) return false
  for (const kind of (await detectBackend()) ? ['transcript', 'cuts'] : ['cuts']) {
    const found = db.prepare(`SELECT f.id,f.media_rev ${LIVE} AND ${TODO[kind]} ORDER BY f.id DESC`).all().find((f) => !skip.has(`${kind}:${f.id}:${f.media_rev}`))
    if (!found) continue
    const file = db.prepare('SELECT * FROM files WHERE id=?').get(found.id)
    try {
      await (kind === 'transcript' ? getTranscript(db, file) : getCuts(db, file))
    } catch (err) {
      skip.add(`${kind}:${file.id}:${file.media_rev}`)
      console.error(`Background ${kind} for file ${file.id}:`, String(err.message).slice(0, 300))
    }
    return true
  }
  return false
}

let busy = false
export function startBackground() {
  const loop = async () => {
    if (busy) return
    busy = true
    try { while (await backgroundOne()) { /* next */ } } catch (err) { console.error('Background work:', err) } finally { busy = false }
  }
  setInterval(loop, 60000).unref()
  setTimeout(loop, 10000).unref()
}
