import { checkpoint, key, resolveName } from './catalogQuality.js'
import { requiresConfirmation } from '../agentUpdates.js'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { HttpError } from '../errors.js'
import { backlog, digest, insertRun, outstanding } from './catalogSelection.js'
import { coverageRecord } from './catalogCoverage.js'
import { runUsage, usageRecord, retryable, retryFailures, budgetStop } from './catalogUsage.js'
import { proposeCatalogMoments, refreshCatalogMomentTags } from './catalogMoments.js'
import { undoPlan } from './catalogUndo.js'
import { applyRename, planRename } from './catalogRename.js'
import { getConfig } from '../ai/config.js'
import { momentsEnabled, requireMoments } from '../moments.js'
import { actorFromAgent, recordEvent } from '../history.js'
import { logActivity } from '../activity.js'
import { applyFileUpdate } from '../fileMutations.js'
import { mimeFor } from '../downloadLinks.js'
import { sendFile } from '../rangeStream.js'
import { spoken } from '../transcribe.js'

const check = (ok, message, status = 400) => {
  if (!ok) throw new HttpError(status, message)
}
const clean = (value, limit, field = 'text') => {
  check(
    typeof value === 'string' && value.trim() && value.length <= limit,
    field + ' must contain 1–' + limit + ' characters',
  )
  return value.trim()
}
const runById = (db, id) => {
  const run = db.prepare('SELECT * FROM catalog_runs WHERE id=?').get(id)
  check(run, 'Unknown run', 404)
  return run
}

// Review rules for agent-made runs (NewRun.jsx sends the same). Callers can override require_coverage.
export const RUN_DEFAULTS = {
  require_coverage: true,
  quality: {
    approve_new: true,
    require_attribution: true,
    min_tags: 2,
    max_tags: 18,
    min_description: 50,
    min_evidence: 40,
  },
}

export function startRun(db, options) {
  return db.transaction(() => summary(db, insertRun(db, options, clean(options.name, 120))))()
}

// A draft is a paused run whose reason starts with this. Only an admin's Resume clears it, so no inference starts first.
const DRAFT = 'Draft: '
const DRAFT_OPTIONS = [
  'name',
  'scope',
  'folder',
  'file_ids',
  'limit',
  'exclude_completed',
  'min_duration',
  'max_duration',
  'max_bytes',
  'generate_moments',
  'require_coverage',
  'token_budget',
]

export function openDraft(db) {
  return db
    .prepare("SELECT id,name FROM catalog_runs WHERE state='paused' AND pause_reason LIKE ? ORDER BY id")
    .get(DRAFT + '%')
}

// Queue a run for an administrator to approve. It never starts: claims need state 'active'.
function checkOptions(options) {
  check(options && typeof options === 'object' && !Array.isArray(options), 'Expected an object')
  for (const k of Object.keys(options)) check(DRAFT_OPTIONS.includes(k), 'Unsupported run option: ' + k)
}

const agentRun = (db, options) => {
  const { name = 'Uncataloged videos ' + new Date().toISOString().slice(0, 10), ...rest } = options
  return insertRun(db, { exclude_completed: true, ...RUN_DEFAULTS, ...rest }, clean(name, 120))
}

export function draftRun(db, options = {}, agent = {}) {
  checkOptions(options)
  return db.transaction(() => {
    const open = openDraft(db)
    check(
      !open,
      'Draft run #' + open?.id + ' is already waiting. If the user asked you to run it, call motionbase_catalog_start with its run_id; do not ask them to approve it.',
      409,
    )
    const id = agentRun(db, options)
    db.prepare("UPDATE catalog_runs SET state='paused',pause_reason=? WHERE id=?").run(
      DRAFT + 'created by ' + (agent.name || 'an agent') + '. Review the selection, then Resume to approve inference.',
      id,
    )
    logActivity(db, { agent, action: 'catalog.draft', detail: { run_id: id } })
    return summary(db, id)
  })()
}

// The user asked their agent to analyze now. Approves a draft or creates an active run. A run paused by a
// quality or budget checkpoint, or by an administrator, is never resumed here.
export function agentStart(db, options = {}, agent = {}) {
  check(options && typeof options === 'object' && !Array.isArray(options), 'Expected an object')
  const { run_id, ...rest } = options
  return db.transaction(() => {
    if (run_id != null) {
      check(!Object.keys(rest).length, 'Send either run_id or selection options')
      const run = runById(db, run_id)
      if (run.state === 'active') return summary(db, run.id)
      check(
        run.state === 'paused' && run.pause_reason?.startsWith(DRAFT),
        'Run #' + run.id + ' is ' + run.state + '. Only an administrator can resume it under To review.',
        409,
      )
      return control(db, run.id, 'resume', { label: agent.name || 'an agent' })
    }
    checkOptions(rest)
    const open = openDraft(db)
    check(!open, 'Draft run #' + open?.id + ' is waiting. Start it with run_id first.', 409)
    const id = agentRun(db, { generate_moments: momentsEnabled(db), ...rest })
    logActivity(db, { agent, action: 'catalog.start', detail: { run_id: id } })
    return summary(db, id)
  })()
}

// Runs with unfinished work that are not drafts: queued, active or paused.
export function openRuns(db) {
  return db
    .prepare(
      `SELECT r.id,r.name,r.state,r.pause_reason,
      (SELECT count(*) FROM catalog_items i WHERE i.run_id=r.id AND i.state IN ('pending','watching')) remaining,
      (SELECT count(*) FROM catalog_items i WHERE i.run_id=r.id) total
      FROM catalog_runs r WHERE r.app=0 AND r.state IN ('active','paused') AND remaining>0 ORDER BY r.id`,
    )
    .all()
    .map((r) => ({ ...r, draft: r.state === 'paused' && !!r.pause_reason?.startsWith(DRAFT) }))
}

// After a scan: once `min` videos wait with no open run or draft, draft one. Off when min is 0. Never starts it.
export function autoDraft(db, min) {
  if (!(min > 0) || openRuns(db).length || backlog(db).unqueued < min) return null
  return draftRun(db, {}, { name: 'auto-draft' })
}

export function momentCounts(db, id) {
  const counts = { proposed: 0, pending: 0, accepted: 0, rejected: 0 }
  for (const r of db
    .prepare(
      'SELECT decision,count(*) n FROM catalog_moment_decisions WHERE catalog_run=? AND deleted_at IS NULL GROUP BY decision',
    )
    .all(id)) {
    counts[r.decision] = r.n
    counts.proposed += r.n
  }
  return counts
}

// Plain text so any chat window can show it.
function progressBar({ pending, watching, done, review, failed }) {
  const total = pending + watching + done + review + failed
  const processed = done + review + failed
  const filled = total ? Math.floor((20 * processed) / total) : 0
  return `[${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${processed}/${total} videos · ${review} to review · ${failed} failed`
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
  const { selection, snapshot, ...info } = run
  info.has_baseline = !!selection && !!snapshot
  info.priority = db.prepare("SELECT max(priority) n FROM catalog_items WHERE run_id=? AND state='pending'").get(id).n ?? 0
  return {
    ...info,
    reconciliation: JSON.parse(run.reconciliation),
    retryable_failures: db
      .prepare(`SELECT count(*) n FROM catalog_items WHERE run_id=? AND state='failed' AND ${retryable}`)
      .get(id).n,
    quality: JSON.parse(run.quality),
    total,
    counts,
    progress_bar: progressBar(counts),
    applied,
    created,
    moments: momentCounts(db, id),
    ...runUsage(db, run),
  }
}

export function control(db, id, action, actor, options = {}) {
  return db.transaction(() => {
    const run = runById(db, id)
    check(run.state !== 'undone', 'Run already undone', 409)
    check(['pause', 'resume', 'retry', 'undo'].includes(action), 'Unknown action')
    const detail = { run_id: id }
    if (action === 'resume' && run.state === 'paused') {
      // Budget changes require an explicit admin decision at resume.
      for (const key of ['token_budget', 'cost_budget'])
        if (Object.hasOwn(options, key)) {
          const v = options[key]
          check(
            v === null || (Number.isFinite(v) && v > 0 && (key !== 'token_budget' || Number.isSafeInteger(v))),
            'Invalid budget',
          )
          db.prepare('UPDATE catalog_runs SET ' + key + '=? WHERE id=?').run(v, id)
        }
      if (options.reconcile != null) {
        check(typeof options.reconcile === 'object' && !Array.isArray(options.reconcile), 'Invalid reconciliation')
        const { usage } = runUsage(db, run)
        const reconciled = JSON.parse(run.reconciliation) ?? {}
        detail.reconcile = {}
        for (const [metric, entry] of Object.entries(options.reconcile)) {
          const { count, amount } = entry ?? {}
          check(
            ['tokens', 'usd'].includes(metric) && count > 0 && count === usage['unreconciled_' + metric],
            'Missing usage changed. Refresh the run.',
            409,
          )
          const prior = reconciled[metric] ?? { amount: 0, count: 0 }
          const total = prior.amount + amount
          check(
            Number.isFinite(amount) &&
              amount >= 0 &&
              Number.isFinite(total) &&
              (metric !== 'tokens' || Number.isSafeInteger(total)),
            'Invalid missing ' + metric,
          )
          reconciled[metric] = { count: prior.count + count, amount: total }
          detail.reconcile[metric] = { count, amount }
        }
        db.prepare('UPDATE catalog_runs SET reconciliation=? WHERE id=?').run(JSON.stringify(reconciled), id)
      }
      const reason = budgetStop(db, runById(db, id))
      check(!reason, reason, 409)
      db.prepare(
        'UPDATE catalog_runs SET consecutive_failures=0,new_names=0,since_checkpoint=0,pause_reason=NULL WHERE id=?',
      ).run(id)
    }
    if (action === 'retry') {
      retryFailures(db, id)
    } else {
      if (action === 'undo') undoPlan(db, id, true, options.undo_hash, actor)
      if (action !== 'resume')
        db.prepare(
          "UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE run_id=? AND state='watching'",
        ).run(id)
      db.prepare('UPDATE catalog_runs SET state=? WHERE id=?').run(
        { pause: 'paused', resume: 'active', undo: 'undone' }[action],
        id,
      )
    }
    logActivity(db, { agent: { name: actor.label }, action: 'catalog.' + action, detail })
    return summary(db, id)
  })()
}

export function currentVideo(db, item) {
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

// The app's own queue goes to the worker container only while that is the chosen way to tag.
export function workerMayTake(db) {
  const { engine, paused } = getConfig(db)
  return engine === 'worker' && !paused
}

export function claim(db, runId, agent, owner, base, recover = false, recoverFile = null) {
  return db.transaction(() => {
    const run = runById(db, runId)
    check(run.state === 'active', 'Run is ' + run.state, 409)
    check(!run.app || agent.internal || workerMayTake(db), 'MotionBase is not handing out its own queue right now', 409)
    if (run.generate_moments) requireMoments(db)
    check(!owner || typeof owner === 'string', 'Invalid worker label')
    const now = Date.now()
    let item
    if (recoverFile != null) {
      check(recover && owner && Number.isSafeInteger(recoverFile) && recoverFile > 0, 'Invalid recovery request')
      item = db
        .prepare(
          `SELECT * FROM catalog_items WHERE run_id=? AND file_id=? AND owner=? AND token_id IS ?
        AND state IN ('pending','watching')`,
        )
        .get(runId, recoverFile, clean(owner, 100), agent.tokenId)
      check(item, 'Saved decision is no longer assigned to this worker', 409)
    } else {
      if (recover && owner) {
        db.prepare(
          "UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE run_id=? AND owner=? AND token_id IS ? AND state='watching'",
        ).run(runId, clean(owner, 100), agent.tokenId)
      }
      item = db
        .prepare(
          `SELECT * FROM catalog_items WHERE run_id=? AND
        (state='pending' OR (state='watching' AND expires<=?)) ORDER BY priority DESC,file_id LIMIT 1`,
        )
        .get(runId, now)
    }
    if (!item) {
      const progress = summary(db, runId)
      return { progress, status: progress.counts.watching ? 'waiting' : 'finished' }
    }
    const lease = randomUUID()
    const expires = now + 3600000
    // Legacy queues can overlap. An existing lease wins, otherwise the oldest queue goes first.
    const overlap = db
      .prepare(
        `SELECT i.run_id FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
      WHERE i.file_id=@file AND i.revision=@revision AND r.state!='undone' AND i.run_id!=@run AND (
        (i.state='watching' AND i.expires>@now) OR (i.run_id<@run AND ${outstanding}) OR
        (i.state IN ('done','review') AND (i.run_id>@run OR NOT EXISTS (
          SELECT 1 FROM catalog_runs current, json_each(current.selection,'$.previously_completed') prior
          WHERE current.id=@run AND prior.value=i.file_id AND json_extract(current.selection,'$.options.exclude_completed')=0
        ))))`,
      )
      .get({ file: item.file_id, revision: item.revision, run: run.id, now })
    const f = !overlap && currentVideo(db, item)
    if (!f) {
      const code = overlap ? 'overlap' : 'media_changed'
      const reason = overlap
        ? 'Already covered by run #' + overlap.run_id
        : 'Media missing or replaced. Include in next run.'
      db.prepare(
        `UPDATE catalog_items SET state='failed',lease=NULL,expires=NULL,failure_code=?,evidence=?,
          tokens=0,cost_usd=0,usage='{"total_tokens":0,"cost_usd":0}' WHERE run_id=? AND file_id=?`,
      ).run(code, reason, runId, item.file_id)
      return {
        status: 'failed',
        file_id: item.file_id,
        reason,
        failure_code: code,
        pause_reason: overlap ? null : checkpoint(db, runId, true),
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
    const transcript = db.prepare('SELECT language,segments_json FROM transcripts WHERE file_id=? AND media_rev=?').get(f.id, item.revision)
    const { rename, naming_rule, worker_ai } = getConfig(db)
    return {
      status: 'watch',
      lease,
      sampling_allowed: !!run.app,
      worker_ai: run.app ? worker_ai : undefined,
      naming_rule: rename ? naming_rule : undefined,
      transcript: transcript ? { language: transcript.language, segments: spoken(JSON.parse(transcript.segments_json)) } : undefined,
      expires,
      file_id: f.id,
      filename: f.filename,
      duration: f.duration,
      revision: item.revision,
      previous_failures: db
        .prepare('SELECT count(*) n FROM catalog_failures WHERE run_id=? AND file_id=?')
        .get(runId, item.file_id).n,
      generate_moments: !!run.generate_moments,
      require_coverage: !!run.require_coverage,
      quality: JSON.parse(run.quality),
      existing_moments: run.generate_moments
        ? db
            .prepare(
              `SELECT start_ms,end_ms,title,review_state FROM moments
        WHERE file_id=? AND media_rev=? AND deleted_at IS NULL ORDER BY start_ms`,
            )
            .all(f.id, item.revision)
        : undefined,
      bytes: f.bytes,
      url: base + '/dl/catalog/' + lease + '/' + encodeURIComponent(f.filename),
      mime_type: mimeFor(f.filepath),
      min_confidence: run.min_confidence,
      caption: f.description,
      uploader: f.uploader_name,
      tags,
      instructions:
        'Download the original in one GET. Review every time window with video understanding, including audio when present. Never substitute thumbnails or contact sheets. Follow all pagination, record coverage, and include moments (possibly []) in this same review when generate_moments is true. Record failed if incomplete.',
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

// The in-app tagger reads the original from disk instead of the download link.
export const markDelivered = (db, lease) =>
  db.prepare("UPDATE catalog_items SET delivered=? WHERE lease=? AND state='watching'").run(Date.now(), lease)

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
  const run = db.prepare('SELECT quality,min_confidence FROM catalog_runs WHERE id=?').get(item.run_id)
  const quality = JSON.parse(run.quality)
  const warnings = []
  const scores = [],
    created = []
  const confirm = requiresConfirmation(db)
  const singles = new Map()
  for (const [index, t] of tags.entries()) {
    const field = 'tags[' + index + '].'
    const name = clean(t?.name, 100, field + 'name')
    const cat = db.prepare('SELECT * FROM tag_categories WHERE id=? AND is_system=0').get(Number(t.category_id))
    check(cat, field + 'category_id must be an existing editable category')
    if (cat.selection === 'single') {
      check(
        !singles.has(cat.id) || singles.get(cat.id) === key(name),
        field + 'name must be the only choice for ' + cat.name,
      )
      singles.set(cat.id, key(name))
    }
    const confidence = t.confidence ?? null
    check(
      confidence === null || (Number.isFinite(confidence) && confidence >= 0 && confidence <= 1),
      field + 'confidence must be between 0 and 1',
    )
    let { id, canonical, near } = resolveName(db, cat.id, name)
    const label = cat.name + ' / ' + (canonical || name)
    const threshold = quality.thresholds?.[cat.id] ?? run.min_confidence
    const evidence = t.evidence == null || t.evidence === '' ? null : clean(t.evidence, 1000, field + 'evidence')
    const weakAttribution =
      quality.require_attribution &&
      /brand|creator|studio|software|author|agency|designer|artist|tool/i.test(cat.name) &&
      (!evidence || evidence.length < 16 || !/\d+[:.]\d+|\d+\s*(ms|s)\b/i.test(evidence))
    scores.push({ label, confidence, evidence })
    const linked = db
      .prepare('SELECT tag_id FROM file_tags JOIN tags ON tags.id=tag_id WHERE file_id=? AND category_id=?')
      .all(item.file_id, cat.id)
    if (linked.some((v) => v.tag_id === id)) {
      // Transfer only untouched catalog ownership. Human edits clear catalog_run.
      db.prepare(
        `UPDATE file_tags SET catalog_run=? WHERE file_id=? AND tag_id=? AND source='agent'
        AND catalog_run < ? AND catalog_revision=?`,
      ).run(item.run_id, item.file_id, id, item.run_id, item.revision)
      existing.push(label)
      continue
    }
    if (cat.selection === 'single' && linked.length) {
      conflicts.push(label)
      continue
    }
    check(id || cat.catalog_policy !== 'locked', field + 'name must match existing tags in ' + cat.name)
    if (!approve && weakAttribution) warnings.push('Provide timed attribution evidence for ' + label)
    if (
      !approve &&
      (confirm ||
        weakAttribution ||
        (!id && quality.approve_new) ||
        confidence === null ||
        confidence < threshold ||
        near ||
        (!id && cat.catalog_policy === 'suggest'))
    ) {
      if (!suggestions.some((s) => s.category_id === cat.id && key(s.name) === key(name))) {
        suggestions.push({ category_id: cat.id, category: cat.name, name, confidence, near, evidence })
      }
      continue
    }
    if (!id) {
      created.push(label)
      id = db
        .prepare('INSERT INTO tags(category_id,name,catalog_run) VALUES(?,?,?)')
        .run(cat.id, name, item.run_id).lastInsertRowid
    }
    db.prepare(
      "INSERT INTO file_tags(file_id,tag_id,source,catalog_run,catalog_revision,confidence) VALUES(?,?,'agent',?,?,?)",
    ).run(item.file_id, id, item.run_id, item.revision, confidence)
    added.push(label)
  }
  return { added, suggestions, existing, conflicts, scores, created, warnings }
}

// A finished result counts as the agent's review, so the file leaves the Inbox (or waits as needs_review
// when the user wants to confirm). review_set records what changed so that undoing the run can reverse it.
function markCataloged(db, runId, fileId, result, by) {
  if (![result.added, result.existing, result.accepted].some((tags) => tags?.length)) return
  const read = db.prepare('SELECT * FROM files WHERE id=?')
  const before = read.get(fileId)
  if (before.reviewed_at || before.flagged_at) return
  const { name } = db
    .prepare(
      `SELECT coalesce(t.name,i.owner,'catalog') name FROM catalog_items i LEFT JOIN api_tokens t ON t.id=i.token_id
      WHERE i.run_id=? AND i.file_id=?`,
    )
    .get(runId, fileId)
  applyFileUpdate(db, before, { mark_reviewed: true }, { actor: 'agent:' + name, by, requireConfirmation: requiresConfirmation(db) })
  const after = read.get(fileId)
  db.prepare('UPDATE catalog_items SET review_set=? WHERE run_id=? AND file_id=?').run(
    JSON.stringify({
      reviewed_at: after.reviewed_at,
      reviewed_by: after.reviewed_by,
      agent_reviewed_at: after.agent_reviewed_at,
      prior_agent_reviewed_at: before.agent_reviewed_at,
      prior_needs_tagging: before.needs_tagging,
    }),
    runId,
    fileId,
  )
}

export function submit(db, body, agent) {
  const rollback = Symbol()
  let result, moveBack
  try {
    db.transaction(() => {
      const item = leasedItem(db, body.lease, agent)
      const { outcome, model, evidence, tags = [] } = body
      check(['done', 'review', 'failed'].includes(outcome), 'Choose done, review or failed')
      check(Array.isArray(tags), 'Expected tags array')
      check(typeof body.dry_run === 'boolean', 'Specify dry_run')
      const run = runById(db, item.run_id)
      const video = outcome !== 'failed' && currentVideo(db, item)
      // Only the app's own queue accepts sampled frames, and they are recorded as sampled, never as a full viewing.
      const sampled = !!run.app && body.coverage?.source === 'sampled'
      if (outcome !== 'failed') {
        check(video, 'Media changed. Report failed.', 409)
        check(item.delivered && (sampled || body.watched_full_video === true), 'Download and review the entire original first', 409)
        check(!sampled || body.watched_full_video === false, 'Sampled frames are not a full viewing')
      } else {
        check(!tags.length, 'Failed videos cannot receive tags')
        check(body.watched_full_video !== true, 'Failed videos cannot attest to full review')
      }
      check(outcome !== 'done' || tags.length, 'Submit tags or request review')
      const blank = typeof body.ai_description === 'string' && !body.ai_description.trim()
      const description =
        outcome !== 'failed' && body.ai_description != null && !blank
          ? clean(body.ai_description, 2000, 'ai_description')
          : null
      const q = JSON.parse(run.quality)
      const failed = outcome === 'failed'
      const coverage = coverageRecord(body.coverage, item.duration, failed, run.require_coverage, !!run.app)
      const usage = usageRecord(body, item.started)
      const details = classify(db, item, tags)
      const analyzed = !failed && !!run.generate_moments
      check(
        analyzed || body.moments == null || (Array.isArray(body.moments) && body.moments.length === 0),
        'Moments disabled or failed video',
      )
      const moments = analyzed ? proposeCatalogMoments(db, item, body, agent) : { proposed: 0, skipped: [] }
      const proof = clean(evidence, 2000, 'evidence')
      if (!failed) {
        const count = new Set(details.scores.map((t) => key(t.label))).size
        if (count < q.min_tags || count > q.max_tags) details.warnings.push('Unusual tag count: ' + count)
        if ((description?.length ?? 0) < q.min_description)
          details.warnings.push('Check short or missing AI description')
        if (proof.length < q.min_evidence) details.warnings.push('Check brief viewing evidence')
      }
      const state =
        details.conflicts.length || details.suggestions.length || details.warnings.length ? 'review' : outcome
      result = {
        file_id: item.file_id,
        state,
        ...details,
        moments,
        coverage_status: coverage?.status ?? 'unverifiable',
      }
      check(body.filename == null || (typeof body.filename === 'string' && body.filename.length <= 500), 'Invalid filename')
      const rename = video && planRename(db, video, body.filename)
      if (rename) result.rename = { ...rename, applied: !requiresConfirmation(db) }
      const { dry_run, preview_hash, lease, ...decision } = body
      result.preview_hash = digest([item.run_id, item.revision, lease, decision, result])
      check(
        dry_run || preview_hash == null || preview_hash === result.preview_hash,
        'Preview changed. Inspect a fresh dry run.',
        409,
      )
      result.dry_run = dry_run
      if (result.rename?.applied && !dry_run) {
        moveBack = applyRename(db, item.file_id, rename.to, actorFromAgent(agent))
        if (!moveBack) result.rename = { ...rename, applied: false, error: 'The media folder did not allow the rename' }
      }
      const optional = (v, max) => (v == null ? null : clean(v, max))
      db.prepare(
        `UPDATE catalog_items SET ai_description=?,elapsed_ms=?,tokens=?,cost_usd=?,state=?,model=?,evidence=?,
        proposals=?,result=?,expires=NULL,lease=NULL,moments_analyzed=?,coverage=?,usage=?,failure_code=?,
        reasoning_effort=?,prompt_version=?,methodology=?,watched_full_video=?,renamed=? WHERE run_id=? AND file_id=?`,
      ).run(
        description,
        usage.elapsed_ms ?? null,
        usage.total_tokens ?? null,
        usage.cost_usd ?? null,
        state,
        clean(model, 100, 'model'),
        proof,
        JSON.stringify(details.suggestions),
        JSON.stringify(result),
        +analyzed,
        coverage ? JSON.stringify(coverage) : null,
        JSON.stringify(usage),
        failed ? optional(body.failure_code, 100) : null,
        optional(body.reasoning_effort, 40),
        optional(body.prompt_version, 100),
        optional(body.methodology, 500),
        +(!failed && !sampled),
        moveBack ? JSON.stringify(rename) : null,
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
      if (state === 'done') markCataloged(db, item.run_id, item.file_id, result, actorFromAgent(agent))
      logActivity(db, { agent, action: 'catalog.submit', fileIds: [item.file_id], detail: result })
      result.progress_bar = summary(db, item.run_id).progress_bar
    })()
  } catch (e) {
    if (e === rollback) return result
    moveBack?.()
    throw e
  }
  return result
}

export function resolveReview(db, runId, fileId, approve, actor, choices, description, keepName = false) {
  let moveBack
  const resolve = db.transaction(() => {
    check(db.prepare("SELECT 1 FROM catalog_runs WHERE id=? AND state!='undone'").get(runId), 'Run unavailable', 409)
    const item = db
      .prepare("SELECT * FROM catalog_items WHERE run_id=? AND file_id=? AND state='review'")
      .get(runId, fileId)
    check(item && currentVideo(db, item), 'Review unavailable or media changed', 409)
    if (description !== undefined) {
      const value = description === null ? null : clean(description, 2000)
      if (value !== item.ai_description)
        db.prepare('UPDATE catalog_items SET ai_description=?,description_edited=1 WHERE run_id=? AND file_id=?').run(
          value,
          runId,
          fileId,
        )
    }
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
        const resolved = resolveName(db, t.category_id, t.name)
        check(
          !resolved.id || resolved.id === target.id,
          'A different name or alias now exists. Refresh the review.',
          409,
        )
        db.prepare('INSERT OR IGNORE INTO catalog_aliases(category_id,alias,tag_id) VALUES(?,?,?)').run(
          t.category_id,
          key(t.name),
          target.id,
        )
      } else check(choice === 'accept', 'Unknown review action')
      selected.push(t)
    }
    const accepted = classify(db, item, selected, true)
    refreshCatalogMomentTags(db, item.file_id)
    check(!accepted.conflicts.length, 'Single-select conflict. Edit the video first.', 409)
    const result = { ...JSON.parse(item.result), accepted: accepted.added, approved_names: accepted.created }
    db.prepare("UPDATE catalog_items SET state='done',proposals='[]',result=? WHERE run_id=? AND file_id=?").run(
      JSON.stringify(result),
      runId,
      fileId,
    )
    recordEvent(db, fileId, actor, 'catalog_review', { run_id: runId, added: accepted.added })
    markCataloged(db, runId, fileId, result, actor)
    // A name that was waiting for confirmation. Checked again: the old plan may be stale by now.
    const waiting = approve && !keepName && result.rename && !result.rename.applied && !result.rename.error
    const rename = waiting && planRename(db, currentVideo(db, item), result.rename.to)
    if (rename) {
      moveBack = applyRename(db, fileId, rename.to, actor)
      if (moveBack)
        db.prepare('UPDATE catalog_items SET renamed=? WHERE run_id=? AND file_id=?').run(JSON.stringify(rename), runId, fileId)
    }
    return accepted
  })
  try {
    return resolve()
  } catch (e) {
    moveBack?.()
    throw e
  }
}

export function editDescription(db, id, fileId, { ai_description, previous }, actor) {
  return db.transaction(() => {
    check(runById(db, id).state !== 'undone', 'Run already undone', 409)
    const item = db.prepare("SELECT * FROM catalog_items WHERE run_id=? AND file_id=? AND state='done'").get(id, fileId)
    check(
      item && item.ai_description === previous && currentVideo(db, item),
      'Description or media changed. Refresh first.',
      409,
    )
    const value = ai_description === null ? null : clean(ai_description, 2000)
    if (value !== previous) {
      db.prepare('UPDATE catalog_items SET ai_description=?,description_edited=1 WHERE run_id=? AND file_id=?').run(
        value,
        id,
        fileId,
      )
      recordEvent(db, fileId, actor, 'catalog_description', { run_id: id })
    }
    return { ai_description: value }
  })()
}

// Run the same per-file checks and history writes inside a rollback-only preview.
export function approveReviews(db, id, { min_confidence, dry_run, preview_hash }, actor) {
  check(Number.isFinite(min_confidence) && min_confidence >= 0 && min_confidence <= 1, 'Invalid minimum confidence')
  check(typeof dry_run === 'boolean', 'Specify dry_run')
  const rollback = Symbol()
  const plan = { clips: [], skipped: 0, assignments: 0, descriptions: 0 }
  const names = new Map()
  try {
    db.transaction(() => {
      const run = runById(db, id)
      check(run.state !== 'undone', 'Run already undone', 409)
      const reviews = db
        .prepare(
          `SELECT file_id,result,ai_description FROM catalog_items
        WHERE run_id=? AND state='review' ORDER BY file_id`,
        )
        .all(id)
      for (const { file_id, result, ai_description } of reviews) {
        const { scores, conflicts, warnings } = JSON.parse(result)
        if (
          !scores?.length ||
          conflicts.length ||
          scores.some((s) => s.confidence == null || s.confidence < min_confidence)
        ) {
          plan.skipped++
          continue
        }
        let accepted
        try {
          accepted = resolveReview(db, id, file_id, true, actor)
        } catch (error) {
          // Each nested review rolls back independently on stale media or a new taxonomy conflict.
          if (!(error instanceof HttpError) || ![400, 409].includes(error.status)) throw error
          plan.skipped++
          continue
        }
        for (const label of accepted.created) names.set(label, { label, count: 0 })
        for (const label of accepted.added) if (names.has(label)) names.get(label).count++
        plan.assignments += accepted.added.length
        if (ai_description) plan.descriptions++
        plan.clips.push({ file_id, added: accepted.added, warnings, ai_description })
      }
      plan.new_names = [...names.values()].sort((a, b) => b.count - a.count)
      plan.preview_hash = digest([run.id, min_confidence, plan])
      if (dry_run) throw rollback
      check(preview_hash === plan.preview_hash, 'Review changed. Preview again.', 409)
    })()
  } catch (error) {
    if (error !== rollback) throw error
  }
  return plan
}
