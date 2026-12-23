// AI proposals for Moments. An agent that has looked at a clip submits what it saw as DRAFTS: moments, tags on
// those moments, a suggested description, and measurements. Nothing becomes real until a person accepts it in the
// Inbox / player. Rules that hold everywhere in here:
//  - a proposal never marks a file reviewed and never touches the file's tags or status
//  - drafts are invisible to search, export and the agent moment list (those only read accepted moments)
//  - submitting is idempotent (idempotency_key) and bounded (MAX_ITEMS per kind)
//  - every proposal has a fingerprint; a proposal a person rejected is skipped when the same thing is submitted again,
//    until someone reopens it
//  - measurements (numbers with a unit and a method) are facts, kept apart from subjective suggestions
import { createHash } from 'crypto'
import { HttpError } from './errors.js'
import { Journal } from './journal.js'
import { logActivity } from './activity.js'
import { recordEvent, truncate } from './history.js'
import { getFile, checkRange, checkTags, int, text, getMoment, serializeMoment, MAX_TITLE, MAX_TEXT, MAX_TAGS, momentsAutoAccept } from './moments.js'
import { resolveName } from './catalog/catalogQuality.js'

export const MAX_ITEMS = 50
export const FIELDS = ['description'] // file fields an agent may suggest a value for
const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
const fp = (...parts) => createHash('sha1').update(parts.join('\u0001')).digest('hex').slice(0, 24)
// text() lets `undefined` through (meaning "unchanged" on edits); here a missing required value is an error.
const need = (v, name, max) => { const t = text(v, name, max, { required: true }); if (t === undefined || t === null) throw new HttpError(400, `${name} is required`); return t }
const num01 = (v, name) => {
  if (v === undefined || v === null) return null
  if (typeof v !== 'number' || !(v >= 0 && v <= 1)) throw new HttpError(400, `${name} must be a number from 0 to 1`)
  return v
}
const list = (v, name) => {
  if (v === undefined) return []
  if (!Array.isArray(v)) throw new HttpError(400, `${name} must be an array`)
  if (v.length > MAX_ITEMS) throw new HttpError(400, `At most ${MAX_ITEMS} ${name} per request; send the rest in another request`)
  return v
}

// "Category/name" or a tag id -> tag id (or null when no such tag exists; the tag is then skipped, never created)
export function resolveTag(db, t, catalog = false) {
  if (Number.isInteger(t)) return db.prepare('SELECT id FROM tags WHERE id = ?').get(t)?.id ?? null
  if (typeof t === 'string' && t.includes('/')) {
    const [cat, ...rest] = t.split('/')
    if (catalog) {
      const name = need(rest.join('/'), 'Moment tag name', 100)
      const category = db.prepare('SELECT id FROM tag_categories WHERE name=? COLLATE NOCASE')
        .get(need(cat, 'Moment tag category', 100))
      return category ? resolveName(db, category.id, name).id ?? null : null
    }
    return db.prepare(`SELECT t.id FROM tags t JOIN tag_categories c ON c.id = t.category_id
      WHERE c.name = ? COLLATE NOCASE AND t.name = ? COLLATE NOCASE`).get(cat.trim(), rest.join('/').trim())?.id ?? null
  }
  throw new HttpError(400, 'tags entries are tag ids or "Category/name" strings')
}

// Earlier decisions for the same fingerprint on this file: the strongest one wins (accepted > pending > rejected).
function priorDecisions(db, fileId, revision) {
  const m = new Map()
  const rank = { rejected: 1, pending: 2, accepted: 3 }
  for (const r of db.prepare(`SELECT p.fingerprint, p.decision FROM analysis_proposals p JOIN media_analysis_runs r ON r.id = p.run_id
    WHERE r.file_id = ? AND r.media_rev = ? AND p.fingerprint IS NOT NULL`).all(fileId, revision)) {
    if (!m.has(r.fingerprint) || rank[r.decision] > rank[m.get(r.fingerprint)]) m.set(r.fingerprint, r.decision)
  }
  return m
}
const SKIP = { rejected: 'previously_rejected', pending: 'already_proposed', accepted: 'already_accepted' }

// Recorded as the decider when the moments_auto_accept setting accepts something without a person.
export const AUTOMATIC = 'automatic'
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
const decided = (auto) => (auto ? { decision: 'accepted', decided_by_label: AUTOMATIC, decided_at: stamp() } : {})

// Both initial proposals and later taxonomy approvals create tags the same way as their moment.
export function addProposedTag(db, runId, momentId, tagId, meta, journal, auto = false) {
  const tag = db.prepare("INSERT INTO moment_tags (moment_id, tag_id, provenance, confidence, evidence, review_state) VALUES (?, ?, 'agent', ?, ?, ?)")
    .run(momentId, tagId, meta.confidence, meta.evidence, auto ? 'accepted' : 'draft')
  journal?.created('moment_tags', Number(tag.lastInsertRowid))
  const proposal = db.prepare("INSERT INTO analysis_proposals (run_id,moment_id,kind,tag_id,fingerprint,decision,decided_by_label,decided_at) VALUES (?,?,'tag',?,?,?,?,?)")
    .run(runId, momentId, tagId, fp(meta.fingerprint, 'tag', tagId), auto ? 'accepted' : 'pending', auto ? AUTOMATIC : null, auto ? stamp() : null)
  journal?.created('analysis_proposals', Number(proposal.lastInsertRowid))
}

export function submitProposals(db, fileId, body, by, { dryRun = false, catalogRun = null } = {}) {
  const file = getFile(db, fileId)
  if (typeof body.idempotency_key !== 'string' || !body.idempotency_key.trim() || body.idempotency_key.length > 120) {
    throw new HttpError(400, 'idempotency_key is required (any unique string, at most 120 characters; resending it returns the first result)')
  }
  // Separate namespace and trusted internal option. Public proposal keys cannot claim a catalog run.
  const key = catalogRun ? `catalog:${catalogRun}:${fileId}:${file.media_rev}` : `${fileId}:${body.idempotency_key.trim()}`
  const existing = db.prepare('SELECT id FROM media_analysis_runs WHERE idempotency_key = ?').get(key)
  if (existing) return { ...describeRun(db, existing.id), replayed: true }
  if (body.media_rev !== undefined && body.media_rev !== file.media_rev) {
    throw new HttpError(409, 'The file changed since you looked at it; fetch it again and re-analyse', { code: 'stale_media_rev', current: { media_rev: file.media_rev } })
  }
  const moments = list(body.moments, 'moments'), measurements = list(body.measurements, 'measurements'), fields = list(body.fields, 'fields')
  if (!moments.length && !measurements.length && !fields.length) throw new HttpError(400, 'Nothing to propose: give moments, measurements and/or fields')

  const prior = priorDecisions(db, fileId, file.media_rev)
  const seen = new Set()
  const accepted = db.prepare("SELECT start_ms, end_ms, title FROM moments WHERE file_id = ? AND media_rev = ? AND deleted_at IS NULL AND review_state = 'accepted'").all(fileId, file.media_rev)
  const plan = { moments: [], measurements: [], fields: [], skipped: [] }
  const skip = (kind, index, reason, extra = {}) => plan.skipped.push({ kind, index, reason, ...extra })

  moments.forEach((m, i) => {
    if (!m || typeof m !== 'object') throw new HttpError(400, `moments[${i}] must be an object`)
    const start_ms = int(m.start_ms, `moments[${i}].start_ms`), end_ms = int(m.end_ms, `moments[${i}].end_ms`)
    try { checkRange(file, start_ms, end_ms) } catch (e) { throw new HttpError(e.status, `moments[${i}]: ${e.message}`) }
    const title = need(m.title, `moments[${i}].title`, MAX_TITLE)
    const description = text(m.description, `moments[${i}].description`, MAX_TEXT) ?? null
    const sound_cue = text(m.sound_cue, `moments[${i}].sound_cue`, MAX_TEXT) ?? null
    const confidence = num01(m.confidence, `moments[${i}].confidence`)
    const evidence = text(m.evidence, `moments[${i}].evidence`, MAX_TEXT) ?? null
    if (catalogRun && (!description || confidence == null || !evidence)) {
      throw new HttpError(400, `moments[${i}] needs a description, confidence and evidence`)
    }
    const fingerprint = fp(fileId, 'moment', start_ms, end_ms, norm(title))
    if (seen.has(fingerprint)) return skip('moment', i, 'duplicate_in_request')
    seen.add(fingerprint)
    if (prior.has(fingerprint)) return skip('moment', i, SKIP[prior.get(fingerprint)])
    if (accepted.some((a) => a.start_ms === start_ms && a.end_ms === end_ms && norm(a.title) === norm(title))) return skip('moment', i, 'already_exists')
    const tags = [], unresolved_tags = []
    const tagList = m.tags === undefined ? [] : m.tags
    if (!Array.isArray(tagList)) throw new HttpError(400, `moments[${i}].tags must be an array`)
    if (catalogRun && tagList.length > MAX_TAGS) throw new HttpError(400, `At most ${MAX_TAGS} tags per moment`)
    for (const t of tagList) {
      const id = resolveTag(db, t, !!catalogRun)
      if (id === null) {
        if (catalogRun && typeof t === 'string') {
          if (!unresolved_tags.includes(t)) unresolved_tags.push(t)
          skip('tag', i, 'awaiting_taxonomy', { tag: t })
        } else skip('tag', i, 'unknown_tag', { tag: t })
        continue
      }
      if (!tags.includes(id)) tags.push(id)
    }
    try { checkTags(db, tags) } catch (e) { throw new HttpError(e.status, `moments[${i}]: ${e.message}`) }
    plan.moments.push({ index: i, start_ms, end_ms, title, description, sound_cue, confidence, evidence, fingerprint, tags, unresolved_tags })
  })

  measurements.forEach((m, i) => {
    if (!m || typeof m !== 'object') throw new HttpError(400, `measurements[${i}] must be an object`)
    const name = need(m.name, `measurements[${i}].name`, 80)
    if (!(typeof m.value === 'number' && Number.isFinite(m.value)) && typeof m.value !== 'string') throw new HttpError(400, `measurements[${i}].value must be a number or a short string`)
    if (typeof m.value === 'string' && m.value.length > 200) throw new HttpError(400, `measurements[${i}].value is at most 200 characters`)
    const unit = text(m.unit, `measurements[${i}].unit`, 20) ?? null
    const method = need(m.method, `measurements[${i}].method`, 200) // how it was measured: required for facts
    let start_ms = null, end_ms = null
    if (m.start_ms !== undefined || m.end_ms !== undefined) {
      start_ms = int(m.start_ms, `measurements[${i}].start_ms`); end_ms = int(m.end_ms, `measurements[${i}].end_ms`)
      try { checkRange(file, start_ms, end_ms) } catch (e) { throw new HttpError(e.status, `measurements[${i}]: ${e.message}`) }
    }
    const fingerprint = fp(fileId, 'measurement', norm(name), m.value, unit, start_ms, end_ms, norm(method))
    if (seen.has(fingerprint)) return skip('measurement', i, 'duplicate_in_request')
    seen.add(fingerprint)
    if (prior.has(fingerprint)) return skip('measurement', i, 'already_recorded')
    plan.measurements.push({ index: i, name, value: m.value, unit, method, start_ms, end_ms, fingerprint })
  })

  const curDesc = db.prepare('SELECT description FROM files WHERE id = ?').get(fileId)?.description ?? null
  fields.forEach((f, i) => {
    if (!f || !FIELDS.includes(f.field)) throw new HttpError(400, `fields[${i}].field must be one of: ${FIELDS.join(', ')}`)
    const value = need(f.value, `fields[${i}].value`, MAX_TEXT)
    const fingerprint = fp(fileId, 'field', f.field, norm(value))
    if (seen.has(fingerprint)) return skip('field', i, 'duplicate_in_request')
    seen.add(fingerprint)
    if (prior.has(fingerprint)) return skip('field', i, SKIP[prior.get(fingerprint)])
    if (norm(curDesc) === norm(value)) return skip('field', i, 'same_as_current')
    plan.fields.push({ index: i, field: f.field, value, evidence: text(f.evidence, `fields[${i}].evidence`, MAX_TEXT) ?? null, confidence: num01(f.confidence, `fields[${i}].confidence`), fingerprint })
  })

  const counts = { moments: plan.moments.length, measurements: plan.measurements.length, fields: plan.fields.length, skipped: plan.skipped.length }
  if (dryRun) {
    return { dry_run: true, applied: false, media_rev: file.media_rev, would_add: counts, plan: { moments: plan.moments.map(({ fingerprint, ...r }) => r), measurements: plan.measurements.map(({ fingerprint, ...r }) => r), fields: plan.fields.map(({ fingerprint, ...r }) => r) }, skipped: plan.skipped }
  }
  if (!counts.moments && !counts.measurements && !counts.fields) {
    return { applied: false, run_id: null, added: counts, skipped: plan.skipped, note: 'Everything was already proposed, decided or identical to what exists, so nothing new was recorded' }
  }

  const label = by?.label ?? null
  const auto = momentsAutoAccept(db)
  const txt = (v) => (v == null ? null : String(v))
  const result = db.transaction(() => {
    const journal = new Journal(db)
    const { lastInsertRowid: runId } = db.prepare(`INSERT INTO media_analysis_runs
      (file_id, media_rev, provider, model, prompt_version, schema_version, taxonomy_version, input_modes, state, actor_label, token_id, idempotency_key, catalog_run, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, datetime('now'))`).run(
      fileId, file.media_rev, txt(truncate(body.provider, 80)), txt(truncate(body.model, 80)), txt(truncate(body.prompt_version, 80)),
      txt(truncate(body.schema_version, 80)), txt(truncate(body.taxonomy_version, 80)),
      Array.isArray(body.input_modes) ? JSON.stringify(body.input_modes.slice(0, 8).map((s) => truncate(String(s), 30))) : null,
      label, by?.token_id ?? null, key, catalogRun)
    journal.created('media_analysis_runs', Number(runId))
    const addProposal = (cols) => {
      const { lastInsertRowid } = db.prepare(`INSERT INTO analysis_proposals
        (run_id, moment_id, kind, field, tag_id, value_json, evidence_start_ms, evidence_end_ms, unit, method, fingerprint, decision, decided_by_label, decided_at)
        VALUES (@run_id, @moment_id, @kind, @field, @tag_id, @value_json, @evidence_start_ms, @evidence_end_ms, @unit, @method, @fingerprint, @decision, @decided_by_label, @decided_at)`)
        .run({ run_id: Number(runId), moment_id: null, field: null, tag_id: null, value_json: null, evidence_start_ms: null, evidence_end_ms: null, unit: null, method: null, decision: 'pending', decided_by_label: null, decided_at: null, ...cols })
      journal.created('analysis_proposals', Number(lastInsertRowid))
      return Number(lastInsertRowid)
    }
    for (const m of plan.moments) {
      const { lastInsertRowid } = db.prepare(`INSERT INTO moments (file_id, run_id, start_ms, end_ms, title, description, sound_cue, review_state, media_rev, created_by, created_by_label)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(fileId, Number(runId), m.start_ms, m.end_ms, m.title, m.description, m.sound_cue, auto ? 'accepted' : 'draft', file.media_rev, by?.user_id ?? null, label)
      if (auto) db.prepare("UPDATE moments SET reviewed_by_label = ?, reviewed_at = datetime('now') WHERE id = ?").run(AUTOMATIC, Number(lastInsertRowid))
      const momentId = Number(lastInsertRowid)
      journal.created('moments', momentId)
      addProposal({ moment_id: momentId, kind: 'moment', value_json: JSON.stringify({ confidence: m.confidence, evidence: m.evidence, unresolved_tags: m.unresolved_tags }), evidence_start_ms: m.start_ms, evidence_end_ms: m.end_ms, fingerprint: m.fingerprint, ...decided(auto) })
      for (const tagId of m.tags) addProposedTag(db, runId, momentId, tagId, m, journal, auto)
    }
    for (const f of plan.fields) {
      addProposal({ kind: 'field', field: f.field, value_json: JSON.stringify({ value: f.value, confidence: f.confidence, evidence: f.evidence }), fingerprint: f.fingerprint })
    }
    for (const m of plan.measurements) {
      addProposal({ kind: 'measurement', field: m.name, value_json: JSON.stringify({ value: m.value }), unit: m.unit, method: m.method, evidence_start_ms: m.start_ms, evidence_end_ms: m.end_ms,
        fingerprint: m.fingerprint, decision: 'accepted', decided_by_label: 'recorded as measured', decided_at: new Date().toISOString().slice(0, 19).replace('T', ' ') })
    }
    recordEvent(db, fileId, by, 'analysis_proposed', { run_id: Number(runId), model: truncate(body.model, 80), ...counts })
    // Catalog undo must consider later decisions and edits. A second generic creation
    // journal would let a reviewer delete accepted moments outside that protection.
    if (catalogRun) return { run_id: Number(runId), activity_id: null }
    const activity_id = logActivity(db, { agent: { tokenId: by?.token_id ?? null, name: label }, action: 'analysis_proposed', fileIds: [fileId], undo: journal, detail: { run_id: Number(runId), ...counts } })
    return { run_id: Number(runId), activity_id }
  })()
  return { applied: true, run_id: result.run_id, activity_id: result.activity_id, media_rev: file.media_rev, added: counts, skipped: plan.skipped,
    note: auto && counts.moments
      ? 'Moments were accepted automatically and are searchable now; the file is NOT marked reviewed.'
      : 'Recorded as drafts. A person reviews them on the Review page; the file is NOT marked reviewed.' }
}

function describeRun(db, runId) {
  const run = db.prepare('SELECT * FROM media_analysis_runs WHERE id = ?').get(runId)
  const c = db.prepare('SELECT kind, COUNT(*) AS n FROM analysis_proposals WHERE run_id = ? GROUP BY kind').all(runId)
  const n = (k) => c.find((r) => r.kind === k)?.n ?? 0
  return { applied: true, run_id: run.id, media_rev: run.media_rev, added: { moments: n('moment'), measurements: n('measurement'), fields: n('field') }, skipped: [] }
}

const parse = (s) => { try { return s ? JSON.parse(s) : {} } catch { return {} } }

// What a reviewer (or the agent that submitted it) sees for one file. state: 'open' = pending + rejected (default),
// 'pending', or 'all'. Suggestions are the moment proposals with their tag proposals; measurements are separate.
export function listProposals(db, fileId, { state = 'open' } = {}) {
  const file = getFile(db, fileId)
  const full = db.prepare('SELECT description FROM files WHERE id = ?').get(fileId)
  const keep = (d) => state === 'all' || (state === 'pending' ? d === 'pending' : d !== 'accepted')
  const rows = db.prepare(`SELECT p.*, r.catalog_run, r.media_rev AS run_media_rev, r.model, r.provider, r.actor_label, r.created_at AS run_created_at
    FROM analysis_proposals p JOIN media_analysis_runs r ON r.id = p.run_id WHERE r.file_id = ? ORDER BY p.id`).all(fileId)
  const runInfo = (p) => ({ id: p.run_id, catalog_run: p.catalog_run, model: p.model, provider: p.provider, by: p.actor_label, at: p.run_created_at })
  const suggestions = [], fields = [], measurements = []
  const tagRows = rows.filter((p) => p.kind === 'tag')
  for (const p of rows.filter((p) => p.kind === 'moment')) {
    if (!keep(p.decision)) continue
    const mrow = db.prepare('SELECT * FROM moments WHERE id = ?').get(p.moment_id)
    if (!mrow || mrow.deleted_at) continue
    const meta = parse(p.value_json)
    suggestions.push({
      proposal_id: p.id, decision: p.decision, confidence: meta.confidence ?? null, evidence: meta.evidence ?? null,
      stale: p.run_media_rev !== file.media_rev, run: runInfo(p),
      unresolved_tags: meta.unresolved_tags ?? [],
      moment: serializeMoment(db, mrow),
      tags: tagRows.filter((t) => t.moment_id === p.moment_id).map((t) => {
        const tag = db.prepare('SELECT t.id, t.name, c.name AS category FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE t.id = ?').get(t.tag_id)
        return tag && { proposal_id: t.id, tag_id: tag.id, name: tag.name, category: tag.category, decision: t.decision }
      }).filter(Boolean),
    })
  }
  for (const p of rows.filter((p) => p.kind === 'field')) {
    if (!keep(p.decision)) continue
    const meta = parse(p.value_json)
    fields.push({ proposal_id: p.id, field: p.field, proposed: meta.value, current: full?.[p.field] ?? null, confidence: meta.confidence ?? null, evidence: meta.evidence ?? null, decision: p.decision, stale: p.run_media_rev !== file.media_rev, run: runInfo(p) })
  }
  for (const p of rows.filter((p) => p.kind === 'measurement')) {
    measurements.push({ proposal_id: p.id, name: p.field, value: parse(p.value_json).value, unit: p.unit, method: p.method, start_ms: p.evidence_start_ms, end_ms: p.evidence_end_ms, run: runInfo(p) })
  }
  const pending = [...suggestions, ...fields].filter((p) => p.decision === 'pending').length
  return { file_id: fileId, media_rev: file.media_rev, pending_count: pending, suggestions, fields, measurements }
}

// Files that have something waiting for a person (for the Inbox badge). Bounded.
export function filesWithPending(db, limit = 500) {
  return db.prepare(`SELECT r.file_id, COUNT(*) AS n FROM analysis_proposals p JOIN media_analysis_runs r ON r.id = p.run_id
    JOIN files f ON f.id = r.file_id AND f.deleted_at IS NULL
    WHERE p.decision = 'pending' AND (p.kind='field' OR (p.kind='moment' AND EXISTS (
      SELECT 1 FROM moments m WHERE m.id=p.moment_id AND m.deleted_at IS NULL
    ))) GROUP BY r.file_id ORDER BY MAX(p.id) DESC LIMIT ?`).all(limit)
}

const owned = (db, fileId, ids) => {
  if (!Array.isArray(ids) || ids.some((n) => !Number.isInteger(n))) throw new HttpError(400, 'proposal ids must be an array of numbers')
  // One complete set of 50 proposals and all of its tag choices can be approved together.
  const maxDecisions = MAX_ITEMS * (MAX_TAGS + 1)
  if (ids.length > maxDecisions) throw new HttpError(400, `At most ${maxDecisions} ids per request`)
  const rows = ids.length ? db.prepare(`SELECT p.*, r.catalog_run, r.media_rev FROM analysis_proposals p JOIN media_analysis_runs r ON r.id = p.run_id
    WHERE r.file_id = ? AND p.id IN (${ids.map(() => '?').join(',')})`).all(fileId, ...ids) : []
  if (rows.length !== new Set(ids).size) throw new HttpError(404, 'Unknown proposal id for this file')
  return rows
}

// A person's decision. body: { accept: [ids], reject: [ids], reopen: [ids], edits: { [momentProposalId]: {start_ms,end_ms,title,description,sound_cue,revision} } }
// Accepting a moment makes it real (accepted, visible to search); accepting a tag does the same for that tag; accepting a
// field writes the file's field. Rejecting a moment also rejects its tags. Reopen puts a rejected proposal back to pending.
export function decideProposals(db, fileId, body, by) {
  const file = getFile(db, fileId)
  const accept = owned(db, fileId, body.accept ?? []), reject = owned(db, fileId, body.reject ?? []), reopen = owned(db, fileId, body.reopen ?? [])
  const edits = body.edits && typeof body.edits === 'object' ? body.edits : {}
  const decisions = [...accept, ...reject, ...reopen]
  if (new Set(decisions.map((p) => p.id)).size !== decisions.length) throw new HttpError(400, 'A proposal cannot be in two lists at once')
  if (accept.some((p) => p.catalog_run && p.media_rev !== file.media_rev)) {
    throw new HttpError(409, 'The original changed since this catalog review', { code: 'stale_media_rev' })
  }
  if ([...accept, ...reject].some((p) => p.catalog_run && p.decision !== 'pending')) {
    throw new HttpError(409, 'This catalog proposal was already decided. Refresh the review.')
  }
  if (!accept.length && !reject.length && !reopen.length) throw new HttpError(400, 'Nothing selected')
  const label = by?.label ?? null
  const decide = (p, decision, journal) => {
    journal.set('analysis_proposals', p.id, ['decision', 'decided_by_label', 'decided_at'])
    db.prepare("UPDATE analysis_proposals SET decision = ?, decided_by_label = ?, decided_at = CASE WHEN ? = 'pending' THEN NULL ELSE datetime('now') END WHERE id = ?").run(decision, decision === 'pending' ? null : label, decision, p.id)
  }
  const setMoment = (journal, id, state, edit) => {
    const cur = getMoment(db, id)
    if (edit?.revision !== undefined && edit.revision !== cur.revision) throw new HttpError(409, 'This moment changed since you opened it', { code: 'stale_revision', current: serializeMoment(db, cur) })
    const next = {
      start_ms: edit?.start_ms === undefined ? cur.start_ms : int(edit.start_ms, 'start_ms'),
      end_ms: edit?.end_ms === undefined ? cur.end_ms : int(edit.end_ms, 'end_ms'),
      title: edit?.title === undefined ? cur.title : text(edit.title, 'title', MAX_TITLE, { required: true }),
      description: edit?.description === undefined ? cur.description : text(edit.description, 'description', MAX_TEXT),
      sound_cue: edit?.sound_cue === undefined ? cur.sound_cue : text(edit.sound_cue, 'sound_cue', MAX_TEXT),
    }
    if (state === 'accepted') {
      if (cur.deleted_at) throw new HttpError(409, 'This moment was deleted')
      checkRange(file, next.start_ms, next.end_ms)
    }
    journal.set('moments', id, ['start_ms', 'end_ms', 'title', 'description', 'sound_cue', 'review_state', 'reviewed_by_label', 'reviewed_at', 'revision', 'updated_at', 'media_rev'])
    db.prepare(`UPDATE moments SET start_ms = ?, end_ms = ?, title = ?, description = ?, sound_cue = ?, review_state = ?,
      reviewed_by_label = ?, reviewed_at = CASE WHEN ? = 'draft' THEN NULL ELSE datetime('now') END, revision = revision + 1, media_rev = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(next.start_ms, next.end_ms, next.title, next.description, next.sound_cue, state, state === 'draft' ? null : label, state, state === 'accepted' ? file.media_rev : cur.media_rev, id)
    journal.expectMomentRevision(id, cur.revision + 1)
  }
  const setMomentTag = (journal, momentId, tagId, state) => {
    const r = db.prepare('SELECT id FROM moment_tags WHERE moment_id = ? AND tag_id = ?').get(momentId, tagId)
    if (!r) return
    journal.set('moment_tags', r.id, ['review_state'])
    db.prepare('UPDATE moment_tags SET review_state = ? WHERE id = ?').run(state, r.id)
  }
  const children = (p) => db.prepare("SELECT * FROM analysis_proposals WHERE moment_id = ? AND kind = 'tag' AND run_id = ?").all(p.moment_id, p.run_id)

  const counts = { accepted: 0, rejected: 0, reopened: 0 }
  const out = db.transaction(() => {
    const journal = new Journal(db)
    for (const p of accept) {
      if (p.kind === 'measurement') continue
      if (p.kind === 'moment') {
        setMoment(journal, p.moment_id, 'accepted', edits[p.id])
        decide(p, 'accepted', journal)
        // accepting a moment on its own carries its tags unless the caller listed them separately (accept or reject)
        const listed = new Set([...accept, ...reject].map((x) => x.id))
        for (const t of children(p)) if (!listed.has(t.id) && t.decision === 'pending') { decide(t, 'accepted', journal); setMomentTag(journal, p.moment_id, t.tag_id, 'accepted') }
      } else if (p.kind === 'tag') {
        decide(p, 'accepted', journal); setMomentTag(journal, p.moment_id, p.tag_id, 'accepted')
      } else if (p.kind === 'field') {
        const v = parse(p.value_json).value
        journal.set('files', fileId, [p.field])
        db.prepare(`UPDATE files SET ${p.field} = ? WHERE id = ?`).run(v, fileId)
        decide(p, 'accepted', journal)
      }
      counts.accepted++
    }
    for (const p of reject) {
      if (p.kind === 'measurement') continue
      if (p.kind === 'moment') {
        setMoment(journal, p.moment_id, 'rejected')
        for (const t of children(p)) if (t.decision !== 'rejected') { decide(t, 'rejected', journal); setMomentTag(journal, p.moment_id, t.tag_id, 'rejected') }
      } else if (p.kind === 'tag') setMomentTag(journal, p.moment_id, p.tag_id, 'rejected')
      decide(p, 'rejected', journal)
      counts.rejected++
    }
    for (const p of reopen) {
      if (p.decision !== 'rejected') continue
      if (p.kind === 'moment') {
        setMoment(journal, p.moment_id, 'draft')
        for (const t of children(p)) if (t.decision === 'rejected') { decide(t, 'pending', journal); setMomentTag(journal, p.moment_id, t.tag_id, 'draft') }
      } else if (p.kind === 'tag') setMomentTag(journal, p.moment_id, p.tag_id, 'draft')
      decide(p, 'pending', journal)
      counts.reopened++
    }
    const detail = { ...counts }
    recordEvent(db, fileId, by, 'analysis_reviewed', detail)
    const activity_id = logActivity(db, { agent: { tokenId: by?.token_id ?? null, name: label }, action: 'analysis_reviewed', fileIds: [fileId], undo: journal, detail })
    return { activity_id }
  })()
  return { ...counts, ...out, ...listProposals(db, fileId) }
}
