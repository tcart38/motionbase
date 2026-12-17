import { momentHistory } from './catalogMoments.js'
import { summary } from './catalog.js'
import { HttpError } from '../errors.js'

const status = "CASE WHEN i.state='watching' AND i.expires<=@now THEN 'pending' ELSE i.state END"
const changed =
  "(f.id IS NULL OR f.is_missing=1 OR f.deleted_at IS NOT NULL OR f.media_rev!=i.revision OR f.file_type!='video' OR i.failure_code='media_changed')"
const missing = 'NOT EXISTS(SELECT 1 FROM current_descriptions d WHERE d.file_id=f.id AND d.revision=f.media_rev)'
const source = 'FROM catalog_items i LEFT JOIN files f ON f.id=i.file_id WHERE i.run_id=@id'

export function results(db, id, { state = '', after = 0, limit = 50 } = {}, all = false) {
  after = Number(after)
  limit = Number(limit)
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError(400, 'Invalid page')
  const rows = db
    .prepare(
      `SELECT i.file_id,i.filename,i.revision,i.bytes,i.duration,i.owner,i.model,i.evidence,i.ai_description,
    i.description_edited,i.withdrawn_moments,i.proposals,i.result,i.attempts,i.moments_analyzed,i.coverage,i.usage,i.tokens,i.elapsed_ms,i.cost_usd,
    i.failure_code,i.reasoning_effort,i.prompt_version,i.methodology,i.watched_full_video,i.delivered,i.started,
    ${status} AS status, CASE WHEN i.state='watching' AND i.expires>@now THEN i.expires END expires,
    COALESCE(${changed},0) changed,f.media_rev current_revision,${missing} missing_description
    ${source} AND i.file_id>@after AND (@state='' OR ${status}=@state OR
      (@state='moments' AND EXISTS(SELECT 1 FROM catalog_moment_decisions m WHERE m.catalog_run=i.run_id AND m.file_id=i.file_id AND m.decision='pending' AND m.deleted_at IS NULL)))
    ORDER BY i.file_id LIMIT @limit`,
    )
    .all({ id, now: Date.now(), after, state, limit: all ? -1 : limit + 1 })
  const prior = db.prepare('SELECT recorded_at,decision FROM catalog_failures WHERE run_id=? AND file_id=? ORDER BY id')
  const moments = momentHistory(db, id)
  const more = !all && rows.length > limit
  if (more) rows.pop()
  const items = rows.map((r) => {
    const decisions = moments(r.file_id)
    const counts = { proposed: 0, pending: 0, accepted: 0, rejected: 0 }
    for (const d of decisions)
      if (!d.deleted_at) {
        counts[d.decision]++
        counts.proposed++
      }
    return {
      ...r,
      changed: !!r.changed,
      missing_description: !!r.missing_description,
      moments: counts,
      moment_decisions: decisions,
      withdrawn_moments: JSON.parse(r.withdrawn_moments) ?? [],
      coverage: JSON.parse(r.coverage),
      usage: JSON.parse(r.usage),
      previous_failures: prior
        .all(id, r.file_id)
        .map((f) => ({ recorded_at: f.recorded_at, ...JSON.parse(f.decision) })),
    }
  })
  return { items, more, next_after: more ? items.at(-1).file_id : null }
}

export function report(db, id, query, { all = false, agent = false } = {}) {
  const run = summary(db, id)
  const raw = db.prepare('SELECT selection,snapshot FROM catalog_runs WHERE id=?').get(id)
  const selection = JSON.parse(raw.selection)
  const audit = db
    .prepare(
      `SELECT sum(COALESCE(${changed},0)) changed,sum(${missing}) missing_description,
      sum(i.moments_analyzed) moments_analyzed,
      sum(coalesce(json_array_length(i.result,'$.suggestions'),0)) suggested,
      sum(coalesce(json_array_length(i.proposals),0)) unresolved,
      sum(coalesce(json_array_length(i.result,'$.added'),0)+coalesce(json_array_length(i.result,'$.accepted'),0)) applied,
      sum(coalesce(json_array_length(i.result,'$.created'),0)+coalesce(json_array_length(i.result,'$.approved_names'),0)) created
    ${source}`,
    )
    .get({ id })
  audit.unresolved_moment_labels = db
    .prepare(
      `SELECT coalesce(sum(json_array_length(p.value_json,'$.unresolved_tags')),0) n
    FROM catalog_moment_decisions d JOIN analysis_proposals p ON p.id=d.proposal_id
    WHERE d.catalog_run=? AND d.decision='pending' AND d.deleted_at IS NULL`,
    )
    .get(id).n
  audit.coverage = { complete: 0, incomplete: 0, unverifiable: 0 }
  for (const row of db
    .prepare(
      `SELECT coalesce(json_extract(coverage,'$.status'),'unverifiable') status,count(*) n
    FROM catalog_items WHERE run_id=? GROUP BY status`,
    )
    .all(id))
    audit.coverage[row.status] = row.n
  audit.excluded = selection?.excluded.length ?? null
  audit.excluded_by_reason = {}
  for (const { reason } of selection?.excluded ?? [])
    audit.excluded_by_reason[reason] = (audit.excluded_by_reason[reason] ?? 0) + 1
  // Current library aggregates make carried-forward pilots visible without
  // disclosing out-of-scope filenames or counting the same revision twice.
  audit.library = db
    .prepare(
      `WITH analyzed AS (
    SELECT i.file_id,i.revision,max(i.state='done') cataloged,max(i.moments_analyzed) moments,
      max(coalesce(json_extract(i.coverage,'$.status')='complete',0)) covered
    FROM catalog_items i JOIN catalog_runs r ON i.run_id=r.id
    WHERE i.state IN ('done','review') AND r.state!='undone' GROUP BY i.file_id,i.revision)
    SELECT count(*) eligible,count(a.file_id) analyzed,count(*)-count(a.file_id) unanalyzed,
      count(*) FILTER(WHERE a.cataloged) cataloged,count(*) FILTER(WHERE a.moments) moments_analyzed,
      count(*) FILTER(WHERE a.covered) complete,count(*) FILTER(WHERE ${missing}) missing_description
    FROM files f LEFT JOIN analyzed a ON a.file_id=f.id AND a.revision=f.media_rev
    WHERE f.is_missing=0 AND f.deleted_at IS NULL AND f.file_type='video'`,
    )
    .get()
  audit.queue_drained = !run.counts.pending && !run.counts.watching
  audit.reconciled =
    run.state !== 'undone' &&
    run.counts.done === run.total &&
    !audit.changed &&
    audit.coverage.complete === run.total &&
    !audit.missing_description &&
    (!run.generate_moments || audit.moments_analyzed === run.total) &&
    !run.moments.pending
  const page = results(db, id, query, all)
  // Catalog-only agents get run results, never lease secrets, local paths,
  // the full library baseline or unrelated, out-of-scope IDs.
  if (agent) return { run, audit, ...page }
  return { run, audit, selection, snapshot: JSON.parse(raw.snapshot), ...page }
}
