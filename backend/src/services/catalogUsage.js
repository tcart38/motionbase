import { HttpError } from './errors.js'

const fields = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'total_tokens',
  'retry_tokens',
  'retries',
  'unknown_attempts',
  'elapsed_ms',
  'cost_usd',
  'estimated_cost_usd',
  'retry_cost_usd',
]
export function usageRecord(body, started) {
  const u = { ...body.usage }
  for (const k of ['tokens', 'cost_usd']) {
    const field = k === 'tokens' ? 'total_tokens' : k
    if (body[k] != null) {
      if (u[field] != null && body[k] !== u[field]) throw new HttpError(400, 'Conflicting ' + k)
      u[field] = body[k]
    }
  }
  for (const [k, n] of Object.entries(u)) {
    if (
      !fields.includes(k) ||
      n < 0 ||
      !(k.endsWith('_usd') ? Number.isFinite(n) && n <= 100000 : Number.isSafeInteger(n))
    )
      throw new HttpError(400, 'Invalid usage: ' + k)
  }
  if (u.input_tokens != null && u.output_tokens != null) {
    const total = u.input_tokens + u.output_tokens
    if (!Number.isSafeInteger(total) || (u.total_tokens != null && u.total_tokens !== total))
      throw new HttpError(400, 'Inconsistent token total')
    u.total_tokens = total
  }
  if (u.cached_input_tokens > u.input_tokens || u.reasoning_tokens > u.output_tokens || u.retry_tokens > u.total_tokens)
    throw new HttpError(400, 'Invalid token breakdown')
  if (started) u.elapsed_ms ??= Math.max(1, Date.now() - started)
  return u
}

const sum = (rows, k) => (rows.some((r) => r[k] != null) ? rows.reduce((n, r) => n + (r[k] ?? 0), 0) : null)
const basis = (rows) => {
  const sources = new Set(
    rows.filter((r) => r.cost != null).map((r) => (r.cost_usd == null ? 'estimated' : 'reported')),
  )
  return sources.size > 1 ? 'mixed' : ([...sources][0] ?? null)
}

export function runUsage(db, run) {
  const items = db
    .prepare('SELECT duration,state,elapsed_ms,tokens,cost_usd,usage FROM catalog_items WHERE run_id=?')
    .all(run.id)
  const archive = db
    .prepare('SELECT decision FROM catalog_failures WHERE run_id=?')
    .all(run.id)
    .map((r) => ({ ...JSON.parse(r.decision), archived: true }))
  const remaining = items.filter((i) => ['pending', 'watching'].includes(i.state))
  const rows = [...items.filter((i) => !['pending', 'watching'].includes(i.state)), ...archive].map((i) => {
    const usage = typeof i.usage === 'string' ? JSON.parse(i.usage) : i.usage
    const row = { ...i, total_tokens: i.tokens, ...usage }
    row.cost = row.cost_usd ?? row.estimated_cost_usd
    if (i.archived) {
      row.retries = (row.retries ?? 0) + 1
      row.retry_tokens = row.total_tokens
      row.retry_cost_usd = row.cost
    }
    return row
  })
  const usage = Object.fromEntries(fields.map((k) => [k, sum(rows, k)]))
  usage.basis = basis(rows)
  usage.unknown_attempts = rows.reduce((n, r) => n + (r.unknown_attempts ?? Number(r.total_tokens == null)), 0)
  const samples = rows.filter((r) => ['done', 'review'].includes(r.state))
  const projected = (key, scale = 1) => {
    const known = samples.filter((r) => r[key] != null)
    if (!known.length) return null
    const weight =
      known.every((r) => r.duration > 0) && remaining.every((r) => r.duration > 0)
        ? (sum(remaining, 'duration') ?? 0) / sum(known, 'duration')
        : remaining.length / known.length
    return sum(known, key) * weight * scale
  }
  const estimate = {
    samples: samples.length,
    seconds: projected('elapsed_ms', 0.001),
    tokens: projected('total_tokens'),
    cost: projected('cost') ?? (run.unit_cost == null ? null : run.unit_cost * remaining.length),
    basis: basis(samples) ?? 'manual',
  }
  for (const k of ['seconds', 'tokens']) if (estimate[k] != null) estimate[k] = Math.round(estimate[k])
  const cost = sum(rows, 'cost')
  const measured = rows.every((r) => r.cost != null && !r.unknown_attempts)
  const seconds = samples.length && samples.every((r) => r.duration > 0) ? sum(samples, 'duration') : null
  usage.avg_cost_video = measured && samples.length ? cost / samples.length : null
  usage.avg_cost_minute = measured && seconds ? (60 * cost) / seconds : null
  usage.speed = seconds && usage.elapsed_ms ? (1000 * seconds) / usage.elapsed_ms : null
  usage.remaining_tokens =
    run.token_budget == null || usage.unknown_attempts || rows.some((r) => r.total_tokens == null)
      ? null
      : run.token_budget - (usage.total_tokens ?? 0)
  usage.remaining_usd = run.cost_budget == null || !measured ? null : run.cost_budget - (cost ?? 0)
  usage.total_projected_cost =
    measured && (estimate.cost != null || !remaining.length) ? (cost ?? 0) + (estimate.cost ?? 0) : null
  return { usage, estimate }
}

export function budgetStop(db, run) {
  if (run.token_budget == null && run.cost_budget == null) return null
  const { usage } = runUsage(db, run)
  for (const [budget, left, label] of [
    [run.token_budget, usage.remaining_tokens, 'Token'],
    [run.cost_budget, usage.remaining_usd, 'Cost'],
  ]) {
    if (budget != null && (left == null || left <= 0))
      return label + (left == null ? ' usage unknown' : ' budget reached')
  }
  return null
}

// Retrying must not erase a failure or reset run spending.
export function retryFailures(db, id) {
  const archive = db.prepare('INSERT INTO catalog_failures(run_id,file_id,decision) VALUES(?,?,?)')
  for (const row of db
    .prepare(
      `SELECT file_id,owner,started,model,reasoning_effort,prompt_version,methodology,
      tokens,cost_usd,elapsed_ms,usage,evidence,coverage,failure_code FROM catalog_items WHERE run_id=? AND state='failed'`,
    )
    .all(id))
    archive.run(
      id,
      row.file_id,
      JSON.stringify({ ...row, coverage: JSON.parse(row.coverage), usage: JSON.parse(row.usage) }),
    )
  db.prepare(
    `UPDATE catalog_items SET state='pending',evidence=NULL,lease=NULL,expires=NULL,started=NULL,delivered=NULL,
    usage=NULL,tokens=NULL,cost_usd=NULL,elapsed_ms=NULL,coverage=NULL,failure_code=NULL,result=NULL,watched_full_video=NULL,
    model=NULL,owner=NULL,reasoning_effort=NULL,prompt_version=NULL,methodology=NULL WHERE run_id=? AND state='failed'`,
  ).run(id)
}
