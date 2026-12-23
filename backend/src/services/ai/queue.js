// The app's own tagging queue. Each request is a catalog run marked `app`, so tags, moments, names and review
// state all keep one undo; people only ever see "waiting", "tagging now" and "couldn't be tagged".
import { HttpError } from '../errors.js'
import { insertRun } from '../catalog/catalogSelection.js'
import { retryable } from '../catalog/catalogUsage.js'
import { RUN_DEFAULTS } from '../catalog/catalog.js'
import { momentsEnabled } from '../moments.js'
import { getConfig } from './config.js'
import { hooks as engine } from './tagger.js'

const usable = "f.file_type='video' AND f.is_missing=0 AND f.deleted_at IS NULL AND f.no_ai=0"
const label = () => 'Tagged by MotionBase ' + new Date().toISOString().slice(0, 16).replace('T', ' ')

function addRun(db, options, priority = 0) {
  const id = insertRun(db, { ...RUN_DEFAULTS, quality: { ...RUN_DEFAULTS.quality, min_tags: 1 }, generate_moments: momentsEnabled(db), ...options }, label())
  db.prepare('UPDATE catalog_runs SET app=1 WHERE id=?').run(id)
  db.prepare('UPDATE catalog_items SET priority=? WHERE run_id=?').run(priority, id)
  return db.prepare('SELECT count(*) n FROM catalog_items WHERE run_id=?').get(id).n
}

const OPEN = `SELECT i.*,r.app,r.state run_state FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
  WHERE i.file_id=? AND r.state!='undone' AND (i.state IN ('pending','watching') OR (i.state='failed' AND ${retryable}))`

const close = (db, item, code, why) =>
  db.prepare("UPDATE catalog_items SET state='failed',failure_code=?,evidence=?,lease=NULL,expires=NULL WHERE run_id=? AND file_id=?").run(code, why, item.run_id, item.file_id)

// "Tag this now" for 1-500 chosen videos: they go to the front, also when already tagged, waiting or failed.
export function tagNow(db, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(Number.isInteger)) throw new HttpError(400, 'file_ids must be 1-500 integers')
  if (getConfig(db).engine === 'off') throw new HttpError(409, 'Choose how videos get tagged in Settings → AI first')
  const out = db.transaction(() => {
    const top = db.prepare("SELECT coalesce(max(priority),0)+1 n FROM catalog_items WHERE state='pending'").get().n
    const fresh = []
    let already = 0, skipped = 0
    for (const id of new Set(ids)) {
      if (!db.prepare(`SELECT 1 FROM files f WHERE f.id=? AND ${usable}`).get(id)) { skipped++; continue }
      const items = db.prepare(OPEN).all(id)
      if (items.some((i) => i.state === 'watching' && i.expires > Date.now())) { already++; continue }
      const waiting = items.find((i) => i.app && i.state === 'pending' && i.run_state === 'active')
      for (const i of items) if (i !== waiting) close(db, i, 'superseded', i.evidence || 'Moved to a newer request')
      if (waiting) { db.prepare('UPDATE catalog_items SET priority=? WHERE run_id=? AND file_id=?').run(top, waiting.run_id, id); already++ }
      else fresh.push(id)
    }
    const queued = fresh.length ? addRun(db, { scope: 'ids', file_ids: fresh, exclude_completed: false }, top) : 0
    if (!queued && !already) throw new HttpError(409, 'Nothing to tag. Images, missing files and videos marked “Never tag” are skipped.')
    return { queued, already, skipped }
  })()
  engine.wake()
  return out
}

// which: 'untagged' = videos without tags; 'unseen' = every video AI has not looked at yet.
export function tagWaiting(db, which) {
  if (!['untagged', 'unseen'].includes(which)) throw new HttpError(400, 'Choose untagged or unseen')
  if (getConfig(db).engine === 'off') throw new HttpError(409, 'Choose how videos get tagged in Settings → AI first')
  const queued = db.transaction(() => addRun(db, { scope: which === 'untagged' ? 'untagged' : 'all', exclude_completed: true }))()
  engine.wake()
  return { queued }
}

// Every video that matches the Library's filters and that AI has not looked at yet.
export function tagFiltered(db, filters) {
  if (getConfig(db).engine === 'off') throw new HttpError(409, 'Choose how videos get tagged in Settings → AI first')
  const queued = db.transaction(() => addRun(db, { scope: 'filtered', filters, exclude_completed: true }))()
  engine.wake()
  return { queued }
}

// Videos that arrived after auto tagging was turned on and were never in any queue at this revision.
export function autoQueue(db) {
  const c = getConfig(db)
  if (c.engine === 'off' || !c.auto_tag) return 0
  const ids = db
    .prepare(`SELECT f.id FROM files f WHERE ${usable} AND f.id>? AND f.duration>0
      AND NOT EXISTS(SELECT 1 FROM catalog_items i WHERE i.file_id=f.id AND i.revision=f.media_rev) LIMIT 500`)
    .pluck().all(c.auto_after_id)
  return ids.length ? db.transaction(() => addRun(db, { scope: 'ids', file_ids: ids }))() : 0
}

export function cancel(db, ids) {
  if (!Array.isArray(ids) || !ids.every(Number.isInteger)) throw new HttpError(400, 'file_ids must be integers')
  return db.transaction(() => {
    let n = 0
    for (const id of ids)
      for (const i of db.prepare(OPEN).all(id)) if (i.app) { close(db, i, 'cancelled', 'Removed from the queue'); n++ }
    return { removed: n }
  })()
}

export function setNeverTag(db, id, never) {
  db.prepare('UPDATE files SET no_ai=? WHERE id=?').run(never ? 1 : 0, id)
  if (never) for (const i of db.prepare(OPEN).all(id)) close(db, i, 'excluded', 'Marked “Never tag”')
}

// Pausing keeps the queue. Resuming also clears the automatic stop after repeated failures.
export function resumeRuns(db) {
  db.prepare("UPDATE catalog_runs SET state='active',pause_reason=NULL,consecutive_failures=0,new_names=0,since_checkpoint=0 WHERE app=1 AND state='paused'").run()
}

const TITLES = {
  timeout: 'It took too long', download: 'The video could not be downloaded', coverage: 'The AI did not watch the whole video',
  video_tool: 'The AI could not open the video', provider: 'The AI service had a problem', schema: 'The AI gave an answer MotionBase could not use',
  rate_limit: 'The AI plan ran out for now', too_large: 'The file is too large', media_changed: 'The file changed or went missing', too_long: 'The video length is unknown',
}
export const reason = (code, evidence) => ({ title: TITLES[code] ?? 'It could not be tagged', detail: evidence || '' })

const LIST = `FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id JOIN files f ON f.id=i.file_id AND f.media_rev=i.revision
  WHERE r.state!='undone' AND f.deleted_at IS NULL AND f.is_missing=0`
const fields = 'f.id,f.filename,f.duration,f.thumbnail_path,f.file_type,i.run_id,i.owner,i.started,i.failure_code,i.evidence,i.model'
const FAILED = `${LIST} AND i.state='failed' AND ${retryable.replace('failure_code', 'i.failure_code')}
  AND NOT EXISTS(SELECT 1 FROM catalog_items d JOIN catalog_runs x ON x.id=d.run_id WHERE d.file_id=i.file_id AND d.run_id>i.run_id AND x.state!='undone')`

export function counts(db) {
  const n = (sql, ...p) => db.prepare('SELECT count(*) n ' + sql).get(...p).n
  const now = Date.now()
  return {
    waiting: n(`${LIST} AND r.app=1 AND (i.state='pending' OR (i.state='watching' AND i.expires<=?))`, now),
    tagging: n(`${LIST} AND i.state='watching' AND i.expires>?`, now),
    failed: n(FAILED),
    untagged: n(`FROM files f WHERE ${usable} AND NOT EXISTS(SELECT 1 FROM file_tags ft JOIN tags t ON t.id=ft.tag_id JOIN tag_categories c ON c.id=t.category_id WHERE ft.file_id=f.id AND c.is_system=0)
      AND NOT EXISTS(SELECT 1 FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id WHERE i.file_id=f.id AND i.revision=f.media_rev AND r.state!='undone' AND (i.state!='failed' OR ${retryable}))`),
    unseen: n(`FROM files f WHERE ${usable}
      AND NOT EXISTS(SELECT 1 FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id WHERE i.file_id=f.id AND i.revision=f.media_rev AND r.state!='undone' AND (i.state!='failed' OR ${retryable}))`),
  }
}

export function listQueue(db) {
  const now = Date.now()
  return {
    tagging: db.prepare(`SELECT ${fields} ${LIST} AND i.state='watching' AND i.expires>? ORDER BY i.started`).all(now),
    waiting: db.prepare(`SELECT ${fields} ${LIST} AND r.app=1 AND (i.state='pending' OR (i.state='watching' AND i.expires<=?)) ORDER BY i.priority DESC,i.run_id,i.file_id LIMIT 200`).all(now),
    failed: db.prepare(`SELECT ${fields} ${FAILED} ORDER BY i.run_id DESC,i.file_id LIMIT 200`).all().map((f) => ({ ...f, reason: reason(f.failure_code, f.evidence) })),
  }
}

// Finished work, newest first, for "Recently tagged" and its undo.
export function history(db, before = null) {
  return db
    .prepare(`SELECT r.id,r.name,r.app,r.state,r.created_at,
      sum(i.state='done') done,sum(i.state='review') review,sum(i.state='failed' AND ${retryable.replace('failure_code', 'i.failure_code')}) failed,
      sum(i.state IN ('pending','watching')) open,sum(i.renamed IS NOT NULL) renamed,min(i.filename) sample
      FROM catalog_runs r JOIN catalog_items i ON i.run_id=r.id WHERE (? IS NULL OR r.id<?)
      GROUP BY r.id HAVING done+review>0 ORDER BY r.id DESC LIMIT 30`)
    .all(before, before)
}

// Everything the player and the review page need to know about one file's tagging.
export function fileState(db, file) {
  const i = db
    .prepare(`SELECT i.* FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
      WHERE i.file_id=? AND i.revision=? AND r.state!='undone' AND (i.state!='failed' OR ${retryable.replace('failure_code', 'i.failure_code')})
      ORDER BY i.state='review' DESC,i.run_id DESC LIMIT 1`)
    .get(file.id, file.media_rev)
  const base = { no_ai: !!file.no_ai, engine: getConfig(db).engine, status: 'none' }
  if (!i) return base
  const result = i.result ? JSON.parse(i.result) : {}
  const coverage = i.coverage ? JSON.parse(i.coverage) : null
  const status = i.state === 'watching' ? (i.expires > Date.now() ? 'tagging' : 'waiting') : i.state === 'pending' ? 'waiting' : i.state
  return {
    ...base, status, run_id: i.run_id, model: i.model, evidence: i.evidence, ai_description: i.ai_description,
    ...(status === 'failed' && { reason: reason(i.failure_code, i.evidence) }),
    ...(status === 'review' && { proposals: JSON.parse(i.proposals ?? '[]'), conflicts: result.conflicts ?? [], warnings: result.warnings ?? [] }),
    rename: result.rename ?? null,
    viewing: coverage && { source: coverage.source, method: coverage.method, frame_count: coverage.frame_count, status: coverage.status },
  }
}
