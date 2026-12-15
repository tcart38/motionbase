import { HttpError } from './errors.js'

export function settings(options) {
  const { failure_limit = 3, tag_limit = 20, min_confidence = 0.8, unit_cost = null } = options
  if (
    ![failure_limit, tag_limit].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 10000) ||
    !Number.isFinite(min_confidence) ||
    min_confidence < 0 ||
    min_confidence > 1 ||
    (unit_cost !== null && (!Number.isFinite(unit_cost) || unit_cost < 0 || unit_cost > 100000))
  ) {
    throw new HttpError(400, 'Check the checkpoint limits, cost and confidence threshold')
  }
  return [failure_limit, tag_limit, min_confidence, unit_cost]
}

// Counters run from the last acknowledgement. Suspend remaining leases in the same transaction.
export function checkpoint(db, id, failed, created = 0) {
  const r = db
    .prepare(
      `UPDATE catalog_runs SET consecutive_failures=CASE WHEN ? THEN consecutive_failures+1 ELSE 0 END,
    new_names=new_names+? WHERE id=? RETURNING *`,
    )
    .get(+failed, created, id)
  const reason =
    r.consecutive_failures >= r.failure_limit
      ? r.consecutive_failures + ' consecutive failures'
      : r.new_names >= r.tag_limit
        ? r.new_names + ' new tags created'
        : null
  if (reason) {
    db.prepare("UPDATE catalog_runs SET state='paused',pause_reason=? WHERE id=?").run(reason, id)
    db.prepare(
      "UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE run_id=? AND state='watching'",
    ).run(id)
  }
  return reason
}

export function forecast(db, run, remaining) {
  const stats = db
    .prepare(
      `SELECT count(*) samples,avg(elapsed_ms) ms, avg(tokens) tokens,avg(cost_usd) cost
      FROM catalog_items WHERE run_id=? AND state IN ('done','review') AND elapsed_ms>0`,
    )
    .get(run.id)
  const cost = stats.cost ?? run.unit_cost
  return {
    samples: stats.samples,
    seconds: stats.ms == null ? null : Math.round((stats.ms * remaining) / 1000),
    tokens: stats.tokens == null ? null : Math.round(stats.tokens * remaining),
    cost: cost == null ? null : cost * remaining,
    basis: stats.cost == null ? 'manual' : 'reported',
  }
}

export const key = (s) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim()
const compact = (s) => key(s).replace(/[\s.]+/g, '')
// Only suggest ambiguous spellings. Short brand names must never be merged by distance.
function closeName(a, b) {
  const x = compact(a),
    y = compact(b)
  if (x === y) return true
  if (Math.min(x.length, y.length) < 5 || Math.abs(x.length - y.length) > 1) return false
  let i = 0
  while (i < x.length && x[i] === y[i]) i++
  return x.slice(i + Number(x.length >= y.length)) === y.slice(i + Number(y.length >= x.length))
}

export function resolveName(db, cat, name) {
  const alias = db
    .prepare(
      'SELECT t.* FROM catalog_aliases a JOIN tags t ON t.id=a.tag_id AND t.category_id=a.category_id WHERE a.category_id=? AND a.alias=?',
    )
    .get(cat, key(name))
  if (alias) return { id: alias.id, canonical: alias.name }
  const tags = db.prepare('SELECT id,name FROM tags WHERE category_id=?').all(cat)
  const exact = tags.filter((t) => key(t.name) === key(name))
  if (exact.length > 1) throw new HttpError(409, 'Ambiguous name: ' + name)
  if (exact.length) return { id: exact[0].id, canonical: exact[0].name }
  return { near: tags.find((t) => closeName(t.name, name))?.name }
}
