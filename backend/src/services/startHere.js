import { isAuthEnabled, countActiveAdmins } from './auth.js'
import { backlog, setupWarnings } from './catalog/catalogSelection.js'
import { openRuns } from './catalog/catalog.js'
import { retryable } from './catalog/catalogUsage.js'
import { buildTaxonomy } from './taxonomy.js'
import { getStyleGuide } from './agentOps.js'
import { listJobs } from './import/importJobs.js'

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's')
const WEEK = 7 * 86400000
const hours = (seconds) => (!seconds ? 'unknown length' : seconds >= 3600 ? (seconds / 3600).toFixed(1) + ' h' : Math.ceil(seconds / 60) + ' min')

// A short, prioritised checklist of what needs doing, limited to what this token can do. `who` is
// 'agent' (do it now with `tool`) or 'human' (ask them; the step needs the admin UI).
export function startHere(db, agent) {
  const steps = []
  const add = (who, say, tool) => steps.push({ who, say, ...(tool && { tool }) })
  const b = backlog(db)
  const runs = openRuns(db)
  const drafts = runs.filter((r) => r.draft)

  if (isAuthEnabled(db) && !countActiveAdmins(db))
    add('human', 'No active administrator exists, so nobody can approve catalog runs. Ask the human to finish setup.')
  const gaps = b.videos ? setupWarnings({ taxonomy: buildTaxonomy(db).categories, style_guide: getStyleGuide(db) }) : []
  if (gaps.length)
    add(
      'human',
      'Catalog setup is incomplete: ' + gaps.slice(0, 3).join(' ') + (gaps.length > 3 ? ' (+' + (gaps.length - 3) + ' more)' : '') +
        ' Ask the human to fix it in Settings before cataloging.',
      'motionbase_taxonomy',
    )
  for (const r of runs.filter((r) => r.state === 'active'))
    add(
      'agent',
      `Run #${r.id} "${r.name}" is active: ${r.remaining} of ${r.total} videos remain. With shell access to the MotionBase repo and Codex, run the worker (python3 worker/catalog_worker.py ${r.id}); otherwise analyse clips yourself with motionbase_catalog_next run_id ${r.id}.`,
      'motionbase_catalog_next',
    )
  for (const r of drafts)
    add(
      'agent',
      `Draft run #${r.id} "${r.name}" (${plural(r.remaining, 'video')}) is ready. If the user asked you to analyze or to run it, call motionbase_catalog_start with run_id ${r.id} now: their request is the approval, so do not ask them to approve it. Otherwise leave it.`,
      'motionbase_catalog_start',
    )
  for (const r of runs.filter((r) => r.state === 'paused' && !r.draft))
    add('human', `Run #${r.id} "${r.name}" is paused${r.pause_reason ? ': ' + r.pause_reason : ''}. Ask the human to check it in AI Catalog and Resume.`, 'motionbase_catalog_report')
  if (b.unqueued && drafts.length)
    add('agent', `${plural(b.unqueued, 'more video')} arrived since the draft. If the user asked you to analyze everything, start the draft, then call motionbase_catalog_start again for these. Otherwise leave them.`, 'motionbase_catalog_start')
  else if (b.unqueued) {
    const names = b.sample.map((f) => f.filename).join(', ')
    add(
      'agent',
      `${plural(b.unqueued, 'video')} (${hours(b.total_duration)}) are not cataloged or queued, e.g. ${names}. If the user asked you to analyze them, call motionbase_catalog_start; otherwise queue a draft for later.`,
      'motionbase_catalog_draft_run',
    )
  }
  const review = db
    .prepare(
      `SELECT count(*) n FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
      WHERE i.state='review' AND r.state!='undone'`,
    )
    .get()
  if (review.n)
    add('human', `${plural(review.n, 'cataloged video')} await human review. Ask the human to review them in AI Catalog (bulk approve is available).`, 'motionbase_catalog_report')
  const failed = db
    .prepare(
      `SELECT count(*) n FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
      WHERE i.state='failed' AND ${retryable} AND r.state!='undone'`,
    )
    .get()
  if (failed.n)
    add('human', `${plural(failed.n, 'failed video')} can be retried. Read why with motionbase_catalog_report (state failed), and if the cause is fixed ask the human to press Retry failures.`, 'motionbase_catalog_report')
  if (!agent.catalogOnly) {
    const since = Date.now() - WEEK
    const jobs = listJobs()
      .filter((j) => j.done && (j.counts.failed || j.counts.interrupted) && Date.parse(j.finished_at || j.created_at) > since)
      .map((j) => j.id)
    if (jobs.length)
      add('agent', `${plural(jobs.length, 'import job')} in the last 7 days had failed items (${jobs.slice(0, 3).join(', ')}). Inspect, then retry what is interrupted.`, 'motionbase_import_job')
  }
  const numbered = steps.map((s, i) => ({ n: i + 1, ...s }))
  return {
    all_clear: !numbered.length,
    ...(numbered.length ? { steps: numbered } : { message: 'Nothing needs doing: every video is cataloged and no run needs attention.' }),
  }
}
