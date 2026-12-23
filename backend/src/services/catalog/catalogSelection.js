import { createHash } from 'node:crypto'
import { buildFileFilter } from '../fileQuery.js'
import { HttpError } from '../errors.js'
import { momentsEnabled, requireMoments } from '../moments.js'
import { retryable } from './catalogUsage.js'
import { settings } from './catalogQuality.js'
import { buildTaxonomy } from '../taxonomy.js'
import { getStyleGuide } from '../agentOps.js'

function canonical(_, value) {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    )
  return value
}
export const digest = (data) => createHash('sha256').update(JSON.stringify(data, canonical)).digest('hex')
const valid = (ok, message) => {
  if (!ok) throw new HttpError(400, message)
}
const positive = (n) => Number.isSafeInteger(n) && n > 0

function validate(db, o) {
  settings(o)
  const { scope = 'all', folder, filters, limit, seed, stratify = [], quality: q = {} } = o
  valid(['all', 'untagged', 'folder', 'ids', 'filtered'].includes(scope), 'Unknown scope')
  if (scope === 'folder')
    valid(positive(folder) && db.prepare('SELECT id FROM folders WHERE id=?').get(folder), 'Choose a folder')
  if (scope === 'filtered') {
    valid(filters && typeof filters === 'object' && !Array.isArray(filters), 'Missing library filters')
    for (const [k, v] of Object.entries(filters)) {
      valid(
        [
          'search',
          'view',
          'folder',
          'group',
          'tags',
          'favorites',
          'untagged',
          'subfolders',
          'status',
          'source',
          'uploader',
          'hasSource',
          'sourcePostId',
          'durationMin',
          'durationMax',
        ].includes(k) && ['string', 'number', 'boolean'].includes(typeof v),
        'Invalid library filter: ' + k,
      )
    }
    valid(filters.search == null || typeof filters.search === 'string', 'Invalid search')
  }
  for (const ids of [o.file_ids, o.exclude_ids])
    valid(ids == null || (Array.isArray(ids) && ids.every(positive)), 'Expected positive video IDs')
  if (scope === 'ids') valid(o.file_ids?.length, 'Select at least one video')
  for (const k of [
    'missing_description',
    'missing_moments',
    'exclude_completed',
    'generate_moments',
    'require_coverage',
  ])
    valid(o[k] == null || typeof o[k] === 'boolean', 'Invalid ' + k)
  valid(limit == null || positive(limit), 'Invalid pilot size')
  valid(seed == null || (typeof seed === 'string' && seed.length <= 120), 'Invalid seed')
  valid(
    Array.isArray(stratify) &&
      stratify.every((k) => ['duration', 'aspect', 'source', 'category'].includes(k)) &&
      (!stratify.length || seed?.trim()),
    'Select a seed for stratified sampling',
  )
  for (const n of [o.min_duration, o.max_duration])
    valid(n == null || (Number.isFinite(n) && n >= 0), 'Invalid duration')
  valid((o.min_duration ?? 0) <= (o.max_duration ?? Infinity), 'Check duration bounds')
  for (const n of [o.max_bytes, o.since_run, o.token_budget])
    valid(n == null || positive(n), 'Invalid file size, previous run or token budget')
  valid(o.cost_budget == null || (Number.isFinite(o.cost_budget) && o.cost_budget > 0), 'Invalid budget')
  valid(q && typeof q === 'object' && !Array.isArray(q), 'Invalid quality options')
  for (const [k, v] of Object.entries(q)) {
    if (k === 'thresholds') {
      valid(v && typeof v === 'object' && !Array.isArray(v), 'Invalid thresholds')
      for (const [category, n] of Object.entries(v))
        valid(
          Number.isFinite(n) &&
            n >= 0 &&
            n <= 1 &&
            db.prepare('SELECT id FROM tag_categories WHERE id=? AND is_system=0').get(category),
          'Invalid category threshold',
        )
    } else if (['approve_new', 'require_attribution'].includes(k)) valid(typeof v === 'boolean', 'Expected a boolean')
    else
      valid(
        ['min_tags', 'max_tags', 'min_description', 'min_evidence', 'checkpoint_interval'].includes(k) &&
          Number.isSafeInteger(v) &&
          v >= 0 &&
          v <= (k.includes('tags') ? 60 : k === 'checkpoint_interval' ? 10000 : 2000),
        'Invalid quality limit ' + k,
      )
  }
  valid((q.min_tags ?? 0) <= (q.max_tags ?? 60), 'Check tag count limits')
}

function source(f) {
  try {
    return new URL(f.source_url).hostname.replace(/^www\./, '')
  } catch {
    return f.upload_source || 'unknown'
  }
}

// Shuffle within joint strata and rotate through nonempty strata in seeded order.
// The same seed and candidate set produce the same sample independent of query order.
function sample(rows, seed, dimensions) {
  if (!seed) return rows
  const buckets = new Map()
  for (const f of rows) {
    const attrs = {
      duration: f.duration == null ? '?' : [10, 30, 60, 300, 1200].filter((s) => f.duration >= s).length,
      aspect: f.aspect_ratio || (f.width && f.height ? Math.sign(f.width - f.height) : '?'),
      source: source(f),
      category: f.categories,
    }
    const key = JSON.stringify(dimensions.map((d) => attrs[d]))
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push({ f, rank: digest([seed, f.id]) })
  }
  const ranked = []
  for (const [key, group] of buckets) {
    const order = digest([seed, key])
    group.sort((a, b) => a.rank.localeCompare(b.rank)).forEach(({ f }, round) => ranked.push({ round, order, f }))
  }
  return ranked.sort((a, b) => a.round - b.round || a.order.localeCompare(b.order)).map((x) => x.f)
}

// Items that finished (done or review) at the file's current media revision, in runs that were not undone.
export const completedAtRevision = `FROM catalog_items i
    JOIN catalog_runs r ON r.id=i.run_id JOIN files f ON f.id=i.file_id AND f.media_rev=i.revision
    WHERE i.state IN ('done','review') AND r.state!='undone'`

export const outstanding = `(i.state IN ('pending','watching') OR (i.state='failed' AND ${retryable}))`

// What a catalog run needs before it can produce a sensible vocabulary.
export function setupWarnings({ taxonomy, style_guide }) {
  const warnings = []
  if (!style_guide.trim()) warnings.push('The style guide is empty. Set naming rules before analysis.')
  for (const c of taxonomy.filter((c) => !c.is_system)) {
    if (!c.tags.length)
      warnings.push(c.catalog_policy === 'locked' ? c.name + ' is locked and has no tags.' : c.name + ' has no tags.')
    if (!c.description?.trim()) warnings.push(c.name + ' has no description.')
  }
  return warnings
}

// Videos with no done or review item at their current media revision. `queued` ones already wait in a run.
export function backlog(db) {
  const rows = db
    .prepare(
      `SELECT f.id,f.filename,f.duration,EXISTS(SELECT 1 FROM catalog_items i
        JOIN catalog_runs r ON r.id=i.run_id WHERE i.file_id=f.id AND i.revision=f.media_rev
        AND r.state!='undone' AND ${outstanding}) queued
      FROM files f WHERE f.file_type='video' AND f.is_missing=0 AND f.deleted_at IS NULL AND f.no_ai=0
      AND f.id NOT IN (SELECT i.file_id ${completedAtRevision}) ORDER BY f.id`,
    )
    .all()
  const waiting = rows.filter((f) => !f.queued)
  return {
    videos: rows.length,
    total_duration: rows.reduce((sum, f) => sum + (f.duration > 0 ? f.duration : 0), 0),
    unknown_duration: rows.filter((f) => !(f.duration > 0)).length,
    queued: rows.length - waiting.length,
    unqueued: waiting.length,
    sample: waiting.slice(0, 5).map((f) => ({ file_id: f.id, filename: f.filename })),
  }
}

export function planSelection(db, o) {
  validate(db, o)
  const { scope = 'all', file_ids, exclude_ids, limit, seed, stratify = [] } = o
  const filters =
    scope === 'filtered'
      ? o.filters
      : scope === 'folder'
        ? { folder: o.folder, subfolders: '1' }
        : scope === 'untagged'
          ? { status: 'untagged' }
          : {}
  const { where, params } = buildFileFilter(db, filters)
  const ids = new Set(file_ids),
    excludedIds = new Set(exclude_ids)
  const scopeIds = new Set(
    db
      .prepare(`SELECT f.id FROM files f WHERE ${where} AND f.file_type='video'`)
      .all(...params)
      .map((f) => f.id),
  )
  const files = db
    .prepare(
      `SELECT f.id,f.media_rev,f.no_ai,f.filename,f.duration,f.file_size,f.width,f.height,f.aspect_ratio,f.source_url,f.upload_source,
    (SELECT group_concat(DISTINCT t.category_id ORDER BY t.category_id) FROM file_tags ft JOIN tags t ON t.id=ft.tag_id
      JOIN tag_categories c ON c.id=t.category_id WHERE ft.file_id=f.id AND c.is_system=0) categories,
    EXISTS(SELECT 1 FROM current_descriptions WHERE file_id=f.id AND revision=f.media_rev) described
    FROM files f WHERE f.file_type='video' AND f.is_missing=0 AND f.deleted_at IS NULL ORDER BY f.id`,
    )
    .all()
  const prior = new Map(
    db
      .prepare(`SELECT i.file_id,max(i.moments_analyzed) analyzed ${completedAtRevision} GROUP BY i.file_id`)
      .all()
      .map((f) => [f.file_id, f]),
  )
  const outstandingRuns = db
    .prepare(
      `SELECT i.file_id,i.run_id FROM catalog_items i
    JOIN catalog_runs r ON r.id=i.run_id JOIN files f ON f.id=i.file_id AND f.media_rev=i.revision
    WHERE r.state!='undone' AND ${outstanding} ORDER BY i.file_id,i.run_id`,
    )
    .all()
    .filter(({ file_id }) => scopeIds.has(file_id) && (scope !== 'ids' || ids.has(file_id)))
  const overlaps = new Set(outstandingRuns.map((r) => r.file_id))
  const baseline = Object.fromEntries(files.map((f) => [f.id, f.media_rev]))
  let previous
  if (o.since_run) {
    const run = db.prepare('SELECT selection FROM catalog_runs WHERE id=?').get(o.since_run)
    previous = run && JSON.parse(run.selection)?.baseline
    valid(previous, 'Previous run does not have a library revision snapshot')
  }
  const excluded = [],
    candidates = [],
    previously_completed = []
  const exclude = (file_id, reason) => excluded.push({ file_id, reason })
  for (const id of ids) if (!baseline[id]) exclude(id, 'Unavailable or not a video')
  for (const f of files) {
    const id = f.id
    if (!scopeIds.has(id) || (scope === 'ids' && !ids.has(id))) {
      exclude(id, 'Outside scope')
      continue
    }
    if (prior.has(id)) previously_completed.push(id)
    if (f.no_ai) exclude(id, 'Marked never tag')
    else if (excludedIds.has(id)) exclude(id, 'Explicit exclusion')
    else if (previous?.[id] === f.media_rev) exclude(id, 'Unchanged since run')
    else if (overlaps.has(id)) exclude(id, 'Outstanding in another run')
    else if (o.exclude_completed !== false && prior.has(id)) exclude(id, 'Already analyzed')
    else if (o.missing_description && f.described) exclude(id, 'Has AI description')
    else if (o.missing_moments && prior.get(id)?.analyzed) exclude(id, 'Moments analyzed')
    else if ((o.min_duration != null || o.max_duration != null) && !(f.duration > 0)) exclude(id, 'Unknown duration')
    else if (f.duration < o.min_duration || (o.max_duration != null && f.duration > o.max_duration))
      exclude(id, 'Outside duration range')
    else if (o.max_bytes != null && (f.file_size == null || f.file_size > o.max_bytes))
      exclude(id, f.file_size == null ? 'Unknown size' : 'Over size limit')
    else candidates.push(f)
  }
  const ordered = sample(candidates, seed, stratify)
  const selected = ordered.slice(0, limit ?? ordered.length)
  for (const f of ordered.slice(selected.length)) exclude(f.id, 'Sample limit')
  const total = (k) => (selected.some((f) => f[k] == null) ? null : selected.reduce((sum, f) => sum + f[k], 0))
  const total_duration = total('duration'),
    total_bytes = total('file_size')
  const stats = db
    .prepare(
      `SELECT sum(i.elapsed_ms)/sum(i.duration)/1000 speed, sum(i.cost_usd)/sum(CASE WHEN i.cost_usd IS NOT NULL THEN i.duration END) rate,
    sum(json_extract(i.usage,'$.estimated_cost_usd'))/sum(CASE WHEN json_extract(i.usage,'$.estimated_cost_usd') IS NOT NULL THEN i.duration END) api_rate
    FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id WHERE i.state IN ('done','review') AND i.duration>0 AND i.elapsed_ms>0 AND r.state!='undone' AND coalesce(json_extract(i.usage,'$.unknown_attempts'),0)=0`,
    )
    .get()
  const rate = stats.rate ?? stats.api_rate
  const estimate = {
    seconds: stats.speed != null && total_duration != null ? Math.round(stats.speed * total_duration) : null,
    cost:
      o.unit_cost != null
        ? selected.length * o.unit_cost
        : rate != null && total_duration != null
          ? rate * total_duration
          : null,
    basis: o.unit_cost != null ? 'manual' : stats.rate != null ? 'reported' : 'estimated',
  }
  const selection_hash = digest(selected.map((f) => [f.id, f.media_rev, f.duration, f.file_size]))
  const snapshot = { taxonomy: buildTaxonomy(db).categories, style_guide: getStyleGuide(db) }
  const warnings = setupWarnings(snapshot)
  if (
    !db
      .prepare(
        `SELECT 1 FROM api_tokens t LEFT JOIN users u ON u.id=t.user_id
    WHERE t.catalog_only=1 AND t.revoked_at IS NULL AND u.disabled_at IS NULL AND coalesce(u.pending,0)=0`,
      )
      .get()
  )
    warnings.push('Create a “Tagging only” token in Settings → AI.')
  if (o.generate_moments && !momentsEnabled(db))
    warnings.push('Moments are off. Enable them in Settings before creating this run.')
  const missing = selected.filter((f) => !(f.duration > 0)).length
  if (missing)
    warnings.push(
      'Missing duration for ' +
        missing +
        ' selected ' +
        (missing === 1 ? 'video.' : 'videos.') +
        ' Check coverage before scaling up.',
    )
  if (overlaps.size) warnings.push('Outstanding work in other runs. Excluded clips · ' + overlaps.size)
  const preview = {
    warnings,
    overlaps: outstandingRuns,
    selected_ids: selected.map((f) => f.id),
    matching: candidates.length,
    total_duration,
    total_bytes,
    excluded,
    previously_completed,
    estimate,
    selection_hash,
  }
  return { preview, selected, baseline, snapshot }
}

export function insertRun(db, o, name) {
  const { preview, selected, baseline, snapshot } = planSelection(db, o)
  if (o.generate_moments) requireMoments(db)
  if (o.selection_hash != null && o.selection_hash !== preview.selection_hash)
    throw new HttpError(409, 'Selection changed. Preview again.')
  valid(selected.length, 'No available videos match this selection')
  const { scope = 'all', quality = {} } = o
  const id = db
    .prepare(
      `INSERT INTO catalog_runs(name,scope,failure_limit,tag_limit,min_confidence,unit_cost,
    selection,snapshot,snapshot_hash,quality,generate_moments,require_coverage,token_budget,cost_budget)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      name,
      scope === 'folder' ? 'folder ' + o.folder : scope,
      ...settings(o),
      JSON.stringify({ ...preview, baseline, options: o }),
      JSON.stringify(snapshot),
      digest(snapshot),
      JSON.stringify(quality),
      Number(!!o.generate_moments),
      Number(!!o.require_coverage),
      o.token_budget ?? null,
      o.cost_budget ?? null,
    ).lastInsertRowid
  const add = db.prepare(
    'INSERT INTO catalog_items(run_id,file_id,filename,revision,duration,bytes) VALUES(?,?,?,?,?,?)',
  )
  for (const f of selected) add.run(id, f.id, f.filename, f.media_rev, f.duration, f.file_size)
  return id
}
