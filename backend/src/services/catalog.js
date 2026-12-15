import { settings, checkpoint, forecast, key, resolveName } from './catalogQuality.js'
import { requiresConfirmation } from './agentUpdates.js'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { HttpError } from './errors.js'
import { buildFileFilter } from './fileQuery.js'
import { actorFromAgent, recordEvent } from './history.js'
import { logActivity } from './activity.js'
import { mimeFor } from './downloadLinks.js'
import { sendFile } from './rangeStream.js'

const check = (ok, message, status = 400) => {
  if (!ok) throw new HttpError(status, message)
}
const clean = (value, limit) => {
  check(
    typeof value === 'string' && value.trim() && value.length <= limit,
    'Expected text of 1–' + limit + ' characters',
  )
  return value.trim()
}
const runById = (db, id) => {
  const run = db.prepare('SELECT * FROM catalog_runs WHERE id=?').get(id)
  check(run, 'Unknown run', 404)
  return run
}

export function startRun(db, options) {
  const { name, scope = 'all', folder, limit } = options
  check(['all', 'untagged', 'folder'].includes(scope), 'Unknown scope')
  if (scope === 'folder')
    check(Number.isInteger(folder) && db.prepare('SELECT id FROM folders WHERE id=?').get(folder), 'Choose a folder')
  check(limit == null || (Number.isSafeInteger(limit) && limit > 0), 'Invalid pilot size')
  const { where, params } = buildFileFilter(db, {
    status: scope === 'untagged' ? scope : '',
    folder: scope === 'folder' ? folder : '',
    subfolders: '1',
  })
  return db.transaction(() => {
    const id = db
      .prepare(
        'INSERT INTO catalog_runs(name,scope,failure_limit,tag_limit,min_confidence,unit_cost) VALUES(?,?,?,?,?,?)',
      )
      .run(clean(name, 120), scope === 'folder' ? 'folder ' + folder : scope, ...settings(options)).lastInsertRowid
    const { changes } = db
      .prepare(
        `INSERT INTO catalog_items(run_id,file_id,filename,revision)
      SELECT ?,f.id,f.filename,f.media_rev FROM files f WHERE ${where} AND f.file_type='video' ORDER BY f.id LIMIT ?`,
      )
      .run(id, ...params, limit ?? -1)
    check(changes, 'No available videos match this selection')
    return summary(db, id)
  })()
}

export function summary(db, id) {
  const run = runById(db, id)
  const counts = { pending: 0, watching: 0, done: 0, review: 0, failed: 0 }
  for (const row of db
    .prepare(
      `SELECT CASE WHEN state='watching' AND expires<=? THEN 'pending' ELSE state END AS bucket,
      COUNT(*) AS n FROM catalog_items WHERE run_id=? GROUP BY bucket`,
    )
    .all(Date.now(), id))
    counts[row.bucket] = row.n
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  if (run.state === 'active' && !counts.pending && !counts.watching) run.state = 'finished'
  const applied = db.prepare('SELECT count(*) n FROM file_tags WHERE catalog_run=?').get(id).n
  const created = db.prepare('SELECT count(*) n FROM tags WHERE catalog_run=?').get(id).n
  return { ...run, total, counts, applied, created, estimate: forecast(db, run, counts.pending + counts.watching) }
}

export function control(db, id, action, actor) {
  return db.transaction(() => {
    const run = runById(db, id)
    check(run.state !== 'undone', 'Run already undone', 409)
    check(['pause', 'resume', 'retry', 'undo'].includes(action), 'Unknown action')
    if (action === 'resume' && run.state === 'paused')
      db.prepare('UPDATE catalog_runs SET consecutive_failures=0,new_names=0,pause_reason=NULL WHERE id=?').run(id)
    if (action === 'retry') {
      db.prepare(
        "UPDATE catalog_items SET state='pending', evidence=NULL, lease=NULL WHERE run_id=? AND state='failed'",
      ).run(id)
    } else {
      if (action === 'undo') {
        // Only links still owned by this run are removable. Human re-adds have no run ID.
        db.prepare("DELETE FROM file_tags WHERE catalog_run=? AND source='agent'").run(id)
        db.prepare(
          `DELETE FROM tags WHERE catalog_run=? AND NOT EXISTS (SELECT 1 FROM file_tags WHERE tag_id=tags.id)
          AND NOT EXISTS (SELECT 1 FROM analysis_proposals WHERE tag_id=tags.id) AND NOT EXISTS (SELECT 1 FROM moment_tags WHERE tag_id=tags.id)`,
        ).run(id)
      }
      if (action !== 'resume')
        db.prepare(
          "UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE run_id=? AND state='watching'",
        ).run(id)
      db.prepare('UPDATE catalog_runs SET state=? WHERE id=?').run(
        { pause: 'paused', resume: 'active', undo: 'undone' }[action],
        id,
      )
    }
    logActivity(db, { agent: { name: actor.label }, action: 'catalog.' + action, detail: { run_id: id } })
    return summary(db, id)
  })()
}

function currentVideo(db, item) {
  const f = db
    .prepare("SELECT * FROM files WHERE id=? AND deleted_at IS NULL AND is_missing=0 AND file_type='video'")
    .get(item.file_id)
  if (!f || f.media_rev !== item.revision) return null
  try {
    const stat = statSync(f.filepath)
    if (
      !stat.size ||
      (f.file_mtime_ms != null && Math.floor(stat.mtimeMs) !== f.file_mtime_ms) ||
      (f.file_size && stat.size !== f.file_size)
    )
      return null
    return { ...f, bytes: stat.size }
  } catch {
    return null
  }
}

export function claim(db, runId, agent, owner, base, recover = false) {
  return db.transaction(() => {
    const run = runById(db, runId)
    check(run.state === 'active', 'Run is ' + run.state, 409)
    check(!owner || typeof owner === 'string', 'Invalid worker label')
    if (recover && owner) {
      db.prepare(
        "UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE run_id=? AND owner=? AND token_id IS ? AND state='watching'",
      ).run(runId, clean(owner, 100), agent.tokenId)
    }
    const now = Date.now()
    const item = db
      .prepare(
        `SELECT * FROM catalog_items WHERE run_id=? AND
      (state='pending' OR (state='watching' AND expires<=?)) ORDER BY file_id LIMIT 1`,
      )
      .get(runId, now)
    if (!item) {
      const progress = summary(db, runId)
      return { progress, status: progress.counts.watching ? 'waiting' : 'finished' }
    }
    const lease = randomUUID()
    const expires = now + 3600000
    const f = currentVideo(db, item)
    if (!f) {
      db.prepare(
        "UPDATE catalog_items SET state='failed',lease=NULL,evidence='Media missing or replaced' WHERE run_id=? AND file_id=?",
      ).run(runId, item.file_id)
      return {
        status: 'failed',
        file_id: item.file_id,
        reason: 'Media missing or replaced',
        pause_reason: checkpoint(db, runId, true),
      }
    }
    db.prepare(
      `UPDATE catalog_items SET state='watching',started=?,lease=?,expires=?,owner=?,token_id=?,delivered=NULL,attempts=attempts+1
      WHERE run_id=? AND file_id=?`,
    ).run(now, lease, expires, clean(owner || agent.name, 100), agent.tokenId, runId, f.id)
    const tags = db
      .prepare(
        `SELECT c.name category,t.name,ft.source FROM file_tags ft JOIN tags t ON ft.tag_id=t.id
      JOIN tag_categories c ON t.category_id=c.id WHERE ft.file_id=?`,
      )
      .all(f.id)
    return {
      status: 'watch',
      lease,
      expires,
      file_id: f.id,
      filename: f.filename,
      duration: f.duration,
      bytes: f.bytes,
      url: base + '/dl/catalog/' + lease + '/' + encodeURIComponent(f.filename),
      mime_type: mimeFor(f.filepath),
      min_confidence: run.min_confidence,
      caption: f.description,
      uploader: f.uploader_name,
      tags,
      instructions:
        'Download the original in one GET. Review every time window with video understanding, including audio when present. Never substitute thumbnails or contact sheets. Record failed if unavailable.',
    }
  })()
}

export function deliver(db, req, res) {
  const item = db
    .prepare(
      `SELECT * FROM catalog_items WHERE lease=? AND state='watching' AND expires>?
    AND (token_id IS NULL OR EXISTS (SELECT 1 FROM api_tokens WHERE id=token_id AND revoked_at IS NULL))`,
    )
    .get(req.params.lease, Date.now())
  const f = item && currentVideo(db, item)
  check(f, 'Video lease expired or media changed', 410)
  res.once('finish', () => {
    if (req.method === 'GET' && res.statusCode === 200 && db.open) {
      db.prepare("UPDATE catalog_items SET delivered=? WHERE lease=? AND state='watching'").run(Date.now(), item.lease)
    }
  })
  check(
    sendFile(req, res, f.filepath, {
      contentType: mimeFor(f.filepath),
      headers: { 'Cache-Control': 'private, no-store' },
    }),
    'File unavailable',
    404,
  )
}

export function leasedItem(db, lease, agent) {
  const item = db
    .prepare('SELECT * FROM catalog_items WHERE lease=? AND token_id IS ?')
    .get(clean(lease, 64), agent.tokenId)
  check(item && item.state === 'watching' && item.expires > Date.now(), 'Lease expired or already submitted', 409)
  return item
}

// The catalog path is additive. A human's single-select choice always wins.
function classify(db, item, tags, approve = false) {
  check(Array.isArray(tags) && tags.length <= 60, 'Send up to 60 tags')
  const added = [],
    suggestions = [],
    existing = [],
    conflicts = []
  const threshold = runById(db, item.run_id).min_confidence
  const scores = [],
    created = []
  const confirm = requiresConfirmation(db)
  const singles = new Map()
  for (const t of tags) {
    const name = clean(t?.name, 100)
    const cat = db.prepare('SELECT * FROM tag_categories WHERE id=? AND is_system=0').get(Number(t.category_id))
    check(cat, 'Choose an existing editable category')
    if (cat.selection === 'single') {
      check(!singles.has(cat.id) || singles.get(cat.id) === key(name), 'Choose only one tag for ' + cat.name)
      singles.set(cat.id, key(name))
    }
    const confidence = t.confidence ?? null
    check(
      confidence === null || (Number.isFinite(confidence) && confidence >= 0 && confidence <= 1),
      'Confidence must be between 0 and 1',
    )
    let { id, canonical, near } = resolveName(db, cat.id, name)
    const label = cat.name + ' / ' + (canonical || name)
    scores.push({ label, confidence })
    const linked = db
      .prepare('SELECT tag_id FROM file_tags JOIN tags ON tags.id=tag_id WHERE file_id=? AND category_id=?')
      .all(item.file_id, cat.id)
    if (linked.some((v) => v.tag_id === id)) {
      existing.push(label)
      continue
    }
    if (cat.selection === 'single' && linked.length) {
      conflicts.push(label)
      continue
    }
    check(id || cat.catalog_policy !== 'locked', 'Only existing tags allowed in ' + cat.name)
    if (
      !approve &&
      (confirm || confidence === null || confidence < threshold || near || (!id && cat.catalog_policy === 'suggest'))
    ) {
      if (!suggestions.some((s) => s.category_id === cat.id && key(s.name) === key(name))) {
        suggestions.push({ category_id: cat.id, category: cat.name, name, confidence, near })
      }
      continue
    }
    if (!id) {
      created.push(label)
      id = db
        .prepare('INSERT INTO tags(category_id,name,catalog_run) VALUES(?,?,?)')
        .run(cat.id, name, item.run_id).lastInsertRowid
    }
    db.prepare("INSERT INTO file_tags(file_id,tag_id,source,catalog_run,confidence) VALUES(?,?,'agent',?,?)").run(
      item.file_id,
      id,
      item.run_id,
      confidence,
    )
    added.push(label)
  }
  return { added, suggestions, existing, conflicts, scores, created }
}

export function submit(db, body, agent) {
  const rollback = Symbol()
  let result
  try {
    db.transaction(() => {
      const item = leasedItem(db, body.lease, agent)
      const { outcome, model, evidence, tags = [] } = body
      check(['done', 'review', 'failed'].includes(outcome), 'Choose done, review or failed')
      check(typeof body.dry_run === 'boolean', 'Specify dry_run')
      if (outcome !== 'failed') {
        check(currentVideo(db, item), 'Media changed. Report failed.', 409)
        check(item.delivered && body.watched_full_video === true, 'Download and review the entire original first', 409)
      } else check(!tags.length, 'Failed videos cannot receive tags')
      check(outcome !== 'done' || tags.length, 'Submit tags or request review')
      const description = outcome !== 'failed' && body.ai_description != null ? clean(body.ai_description, 2000) : null
      const { tokens = null, cost_usd = null } = body
      check(tokens === null || (Number.isSafeInteger(tokens) && tokens >= 0), 'Invalid token count')
      check(cost_usd === null || (Number.isFinite(cost_usd) && cost_usd >= 0 && cost_usd <= 100000), 'Invalid cost')
      const details = classify(db, item, tags)
      const state = details.conflicts.length || details.suggestions.length ? 'review' : outcome
      result = { file_id: item.file_id, state, ...details, dry_run: body.dry_run }
      db.prepare(
        `UPDATE catalog_items SET ai_description=?,elapsed_ms=?,tokens=?,cost_usd=?,state=?,model=?,evidence=?,proposals=?,result=?,expires=NULL,lease=NULL
        WHERE run_id=? AND file_id=?`,
      ).run(
        description,
        item.started ? Math.max(1, Date.now() - item.started) : null,
        tokens,
        cost_usd,
        state,
        clean(model, 100),
        clean(evidence, 2000),
        JSON.stringify(details.suggestions),
        JSON.stringify(result),
        item.run_id,
        item.file_id,
      )
      result.pause_reason = checkpoint(db, item.run_id, state === 'failed', details.created.length)
      if (body.dry_run) throw rollback
      if (db.prepare('SELECT 1 FROM files WHERE id=?').get(item.file_id)) {
        recordEvent(db, item.file_id, actorFromAgent(agent), 'cataloged', {
          run_id: item.run_id,
          state,
          added: details.added,
        })
      }
      logActivity(db, { agent, action: 'catalog.submit', fileIds: [item.file_id], detail: result })
    })()
  } catch (e) {
    if (e !== rollback) throw e
  }
  return result
}

export function resolveReview(db, runId, fileId, approve, actor, choices) {
  return db.transaction(() => {
    check(runById(db, runId).state !== 'undone', 'Run already undone', 409)
    const item = db
      .prepare("SELECT * FROM catalog_items WHERE run_id=? AND file_id=? AND state='review'")
      .get(runId, fileId)
    check(item && currentVideo(db, item), 'Review unavailable or media changed', 409)
    const tags = approve ? JSON.parse(item.proposals) : []
    const selected = []
    for (const [i, t] of tags.entries()) {
      const choice = choices?.[i] ?? 'accept'
      if (choice === 'skip') continue
      if (choice === 'merge') {
        const target = db
          .prepare('SELECT id FROM tags WHERE category_id=? AND name=?')
          .get(t.category_id, t.near ?? null)
        check(target, 'Matching tag changed', 409)
        db.prepare('INSERT OR REPLACE INTO catalog_aliases(category_id,alias,tag_id) VALUES(?,?,?)').run(
          t.category_id,
          key(t.name),
          target.id,
        )
      } else check(choice === 'accept', 'Unknown review action')
      selected.push(t)
    }
    const accepted = classify(db, item, selected, true)
    check(!accepted.conflicts.length, 'Single-select conflict. Edit the video first.', 409)
    db.prepare("UPDATE catalog_items SET state='done',proposals='[]',result=? WHERE run_id=? AND file_id=?").run(
      JSON.stringify({ ...JSON.parse(item.result), accepted: accepted.added }),
      runId,
      fileId,
    )
    recordEvent(db, fileId, actor, 'catalog_review', { run_id: runId, added: accepted.added })
    return accepted
  })()
}
