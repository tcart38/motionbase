import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import { startTestServer, addFile } from './helpers.js'
import { startRun, claim, control, summary, submit, resolveReview } from '../src/services/catalog/catalog.js'
import { planSelection } from '../src/services/catalog/catalogSelection.js'
import { coverageRecord } from '../src/services/catalog/catalogCoverage.js'
import { report } from '../src/services/catalog/catalogReport.js'

const by = { label: 'admin' }
const agent = { name: 'worker', tokenId: null }
async function fixture(t) {
  const ctx = await startTestServer({ PUBLIC_URL: '' })
  t.after(() => ctx.close())
  ctx.db.prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Style','expand')").run()
  ctx.category = ctx.db.prepare("SELECT id FROM tag_categories WHERE name='Style'").get().id
  return ctx
}

function delivered(ctx, run) {
  const v = claim(ctx.db, run.id, agent, 'fixture', ctx.baseUrl)
  ctx.db.prepare('UPDATE catalog_items SET delivered=? WHERE lease=?').run(Date.now(), v.lease)
  return (extra) =>
    submit(
      ctx.db,
      {
        lease: v.lease,
        model: 'fixture',
        outcome: 'done',
        watched_full_video: true,
        dry_run: false,
        ai_description: 'A bouncing shape',
        evidence: '1s shape, 5s bounce, 9s settle',
        tags: [{ category_id: ctx.category, name: 'Bounce', confidence: 0.91 }],
        ...extra,
      },
      agent,
    )
}

const window = (start_ms, end_ms, extra = {}) => ({
  start_ms,
  end_ms,
  fps: 4,
  pages: 1,
  pagination_complete: true,
  frames: true,
  audio: true,
  frame_count: 40,
  ...extra,
})
const coverage = {
  duration_ms: 10000,
  source: 'cli',
  status: 'complete',
  has_audio: true,
  audio_status: 'silent',
  windows: [window(0, 10000)],
}

test('seeded stratification, filtered groups, exclusion reasons, preview freshness and whole-library baseline', async (t) => {
  const ctx = await fixture(t),
    { db } = ctx
  db.prepare("INSERT INTO media_groups(title) VALUES('Group')").run()
  const ids = Array.from({ length: 40 }, (_, i) =>
    addFile(ctx, 'sample' + i + '.mp4', { group_id: 1, duration: i % 2 ? 5 : 70, is_favorite: +(i < 3), file_size: 1 }),
  )
  const large = addFile(ctx, 'recording.mp4', { duration: 3960, file_size: 7440000000 })
  const o = {
    seed: 'studio',
    stratify: ['duration', 'category', 'aspect', 'source'],
    limit: 20,
    max_bytes: 2,
    exclude_ids: [ids[0]],
  }
  const preview = (opts) => planSelection(db, opts).preview
  const plan = preview(o)
  assert.deepEqual(plan, preview(o))
  assert.equal(plan.matching, 39)
  assert.equal(plan.total_duration, 750)
  assert.equal(plan.total_bytes, 20)
  assert.notDeepEqual(plan.selected_ids, preview({ ...o, seed: 'other' }).selected_ids)
  assert.equal(plan.excluded.find((f) => f.file_id === large).reason, 'Over size limit')
  assert.deepEqual(
    preview({ scope: 'filtered', filters: { favorites: '1', search: 'sample' } }).selected_ids,
    ids.slice(0, 3),
  )
  assert.deepEqual(preview({ min_duration: 300, max_duration: 4000 }).selected_ids, [large])
  const options = { scope: 'ids', file_ids: [ids[1], ids[2], 9999] }
  const p = (await ctx.post('/api/catalog/preview', options)).data
  assert.deepEqual(p.selected_ids, ids.slice(1, 3))
  assert.equal(db.prepare('SELECT count(*) n FROM catalog_runs').get().n, 0)
  const run = startRun(db, { ...options, name: 'Specific', selection_hash: p.selection_hash })
  const late = addFile(ctx, 'later.mp4')
  db.prepare('UPDATE files SET media_rev=2 WHERE id=?').run(ids[2])
  assert.throws(() => startRun(db, { ...options, name: 'Stale', selection_hash: p.selection_hash }), /Preview again/)
  assert.deepEqual(preview({ since_run: run.id }).selected_ids, [ids[2], late])
  assert.equal(report(db, run.id).audit.changed, 1)
  assert.equal(summary(db, run.id).total, 2)
})

test('coverage requires contiguous windows, audio when available and all pages, including long originals', () => {
  const record = (v) => coverageRecord({ ...coverage, ...v }, 10, false, true)
  for (const windows of [
    [],
    [window(0, 5000), window(5001, 10000)],
    [window(0, 10000, { audio: false })],
    [window(0, 10000, { pagination_complete: false })],
    [window(0, 10000, { frame_count: 0 })],
  ])
    assert.throws(() => record({ windows }), /Incomplete/)
  const sampleGap = [{ start_ms: 321, end_ms: 987 }]
  assert.throws(() => record({ audio_uncovered: sampleGap }), /Incomplete/)
  assert.deepEqual(
    coverageRecord({ ...coverage, audio_uncovered: sampleGap }, 10, true, true).audio_uncovered,
    sampleGap,
  )
  assert.throws(() => record({ duration_ms: 11000 }), /Incomplete/)
  // A short undecodable tail (container longer than last frame/sample) is tolerated; a longer one is not.
  const tail = (end, v = {}) => coverageRecord({ ...coverage, windows: [window(0, end)], ...v }, 10, false, true)
  assert.equal(tail(9959).status, 'complete')
  assert.equal(tail(9900, { uncovered: [{ start_ms: 9900, end_ms: 10000 }] }).status, 'complete')
  assert.throws(() => tail(9899), /Incomplete/)
  assert.throws(() => record({ windows: [window(0, 4000), window(4050, 10000)] }), /Incomplete/)
  assert.throws(() => coverageRecord(null, 10, false, true), /required/)
  assert.equal(record({ source: 'model' }).status, 'unverifiable')
  assert.equal(
    record({ audio_status: 'unsupported', windows: [window(0, 10000, { audio: false })] }).status,
    'unverifiable',
  )
  assert.equal(
    record({ has_audio: false, audio_status: 'absent', windows: [window(0, 10000, { audio: false })] }).status,
    'complete',
  )
  const windows = Array.from({ length: 132 }, (_, i) => window(30000 * i, 30000 * (i + 1)))
  windows.push(window(300, 600, { detail: true, fps: 25, pages: 2 }))
  const long = { ...coverage, duration_ms: 3960000, windows }
  assert.equal(coverageRecord(long, 3960, false, true).status, 'complete')
  windows.splice(45, 1)
  assert.deepEqual(coverageRecord(long, 3960, true, true).uncovered, [{ start_ms: 1350000, end_ms: 1380000 }])
})

test('carry forward pilots, audit a drained queue, paginate without credentials, preserve human descriptions on undo', async (t) => {
  const ctx = await fixture(t),
    { db } = ctx
  const id = addFile(ctx, 'first.mp4', { description: 'Original caption' })
  const second = addFile(ctx, 'next.mp4', { duration: 60 })
  const run = startRun(db, { name: 'audit', require_coverage: true })
  const send = delivered(ctx, run)
  assert.throws(() => send({}), /required/)
  assert.throws(() => send({ coverage: { ...coverage, windows: [window(1000, 10000)] } }), /Incomplete/)
  const usage = {
    input_tokens: 90,
    cached_input_tokens: 50,
    output_tokens: 10,
    reasoning_tokens: 4,
    estimated_cost_usd: 1,
    elapsed_ms: 20000,
  }
  assert.throws(() => send({ coverage, usage: { ...usage, total_tokens: 1 } }), /token total/)
  const preview = send({ coverage, usage, dry_run: true })
  send({ coverage, usage, preview_hash: preview.preview_hash })
  const stats = summary(db, run.id)
  assert.equal(stats.usage.total_tokens, 100)
  assert.equal(stats.usage.total_projected_cost, 7)
  assert.equal(stats.estimate.seconds, 120)
  assert.equal(stats.usage.basis, 'estimated')
  const path = '/api/catalog/' + run.id
  const lease = claim(db, run.id, agent, 'worker', ctx.baseUrl)
  const active = report(db, run.id, { limit: 1 })
  assert.equal(active.run.counts.watching, 1)
  assert.equal(active.next_after, id)
  assert(!JSON.stringify(report(db, run.id)).includes(lease.lease))
  submit(
    db,
    {
      lease: lease.lease,
      outcome: 'failed',
      failure_code: 'coverage',
      model: 'fixture',
      dry_run: false,
      evidence: 'Missing middle',
      coverage: { ...coverage, duration_ms: 60000, windows: [window(0, 10000)], status: 'incomplete' },
    },
    agent,
  )
  const r = report(db, run.id, { after: id })
  assert.equal(r.items[0].file_id, second)
  assert.equal(r.audit.library.complete, 1)
  assert.equal(r.audit.library.unanalyzed, 1)
  assert.equal(r.audit.queue_drained, true)
  assert.equal(r.audit.reconciled, false)
  assert.deepEqual(r.audit.coverage, { complete: 1, incomplete: 1, unverifiable: 0 })
  for (const filter of ['exclude_completed', 'missing_description'])
    assert.deepEqual(planSelection(db, { [filter]: true }).preview.selected_ids, [])
  const undo = (await ctx.get(path + '/undo-preview')).data
  assert.equal(undo.hide_descriptions.length, 1)
  assert.equal(summary(db, run.id).created, 1)
  const endpoint = path + '/description/' + id
  const change = { previous: 'A bouncing shape', ai_description: 'Hand-edited' }
  assert.equal((await ctx.post(endpoint, change)).status, 200)
  assert.equal((await ctx.post(endpoint, change)).status, 409)
  assert.equal((await ctx.post(path + '/undo', { confirm: true, undo_hash: undo.undo_hash })).status, 409)
  const fresh = (await ctx.get(path + '/undo-preview')).data
  assert.equal(fresh.preserve_descriptions.length, 1)
  assert.equal((await ctx.post(path + '/undo', { confirm: true, undo_hash: fresh.undo_hash })).status, 200)
  const file = (await ctx.get('/api/files/' + id)).data
  assert.equal(file.ai_description, 'Hand-edited')
  assert.equal(file.description, 'Original caption')
  assert.equal((await ctx.get(path + '/export')).data.items[0].coverage.status, 'complete')
  assert.equal(planSelection(db, { exclude_completed: true }).preview.selected_ids.length, 2)
})

test('quality checks respect thresholds, attribution and human approval of new names, with snapshots', async (t) => {
  const ctx = await fixture(t),
    { db, category } = ctx
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('style_guide','Use canonical spelling')").run()
  const id = addFile(ctx, 'quality.mp4')
  const brand = db.prepare("SELECT id FROM tag_categories WHERE name='Brand'").get().id
  db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Wave'),(?,'Acme')").run(category, brand)
  const run = startRun(db, {
    name: 'quality',
    quality: {
      thresholds: { [category]: 0.99 },
      require_attribution: true,
      approve_new: true,
      min_description: 40,
      min_evidence: 60,
      max_tags: 2,
      checkpoint_interval: 1,
    },
  })
  const decision = delivered(
    ctx,
    run,
  )({
    tags: [
      { category_id: category, name: 'Wave', confidence: 0.97 },
      { category_id: category, name: 'Pop', confidence: 1 },
      { category_id: brand, name: 'Acme', confidence: 1 },
    ],
  })
  assert.equal(decision.suggestions.length, 3)
  assert.equal(decision.warnings.length, 4)
  assert.equal(summary(db, run.id).state, 'paused')
  db.prepare("UPDATE settings SET value='Changed' WHERE key='style_guide'").run()
  assert.equal(report(db, run.id).snapshot.style_guide, 'Use canonical spelling')
  assert.equal(report(db, run.id).audit.unresolved, 3)
  resolveReview(db, run.id, id, true, by, ['accept', 'skip', 'skip'])
  assert.equal(summary(db, run.id).applied, 1)
  assert.equal(report(db, run.id).audit.unresolved, 0)
  assert.equal(report(db, run.id).audit.suggested, 3)
})

test('retry archives preserve usage, budget pauses survive retry, unknown spend stops', async (t) => {
  const ctx = await fixture(t),
    { db } = ctx
  addFile(ctx, 'pilot.mp4')
  const run = startRun(db, { name: 'budget', token_budget: 100, cost_budget: 0.1 })
  const fail = {
    tags: [],
    outcome: 'failed',
    watched_full_video: false,
    evidence: 'Provider unavailable',
    failure_code: 'provider',
  }
  const decision = delivered(ctx, run)({ ...fail, tokens: 100, cost_usd: 0.02 })
  assert.match(decision.pause_reason, /Token/)
  control(db, run.id, 'retry', by)
  assert.throws(() => control(db, run.id, 'resume', by), /budget/)
  control(db, run.id, 'resume', by, { token_budget: 300 })
  delivered(ctx, run)({ tokens: 80, cost_usd: 0.09 })
  const { run: r, items } = report(db, run.id)
  assert.equal(r.usage.total_tokens, 180)
  assert.equal(r.usage.retry_tokens, 100)
  assert.match(r.pause_reason, /Cost/)
  assert.equal(items[0].previous_failures[0].failure_code, 'provider')
  const unknown = startRun(db, { name: 'unknown', exclude_completed: false, cost_budget: 20 })
  assert.match(delivered(ctx, unknown)(fail).pause_reason, /unknown/)
})

// Exercise the entire JSONL → supervisor → HTTP MCP → SQLite path without a
// provider or real CLI. The executable search path contains only the fixture.
test('mocked supervisor preserves coverage, pricing and Moment drafts through catalog-only MCP', async (t) => {
  const ctx = await fixture(t),
    { db } = ctx
  process.env.PORT = new URL(ctx.baseUrl).port
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const token = (await ctx.post('/api/tokens', { name: 'fixture', catalog_only: true })).data.token
  const id = addFile(ctx, 'original.mp4')
  const run = startRun(db, {
    name: 'Synthetic',
    require_coverage: true,
    generate_moments: true,
    quality: { approve_new: true },
  })
  const worker = fileURLToPath(new URL('../../worker/catalog_worker.py', import.meta.url))
  const { stdout: python } = await promisify(execFile)('python3', ['-c', 'import sys; print(sys.executable)'])
  writeFileSync(
    ctx.dataDir + '/codex',
    `#!${python.trim()} -B
import json, os, sys
from pathlib import Path
assert not any(k.startswith("MOTIONBASE_") for k in os.environ)
assert sys.argv[sys.argv.index("--model")+1]=="gpt-6.3-astra"
marker=Path.home()/"limited"
if not marker.exists():
    marker.touch()
    print(json.dumps(dict(type="turn.failed",error=dict(message="Usage limit reached. Try again in 50ms"))))
    sys.exit(1)
def emit(tool,args,data,blocks=[]):
    print(json.dumps(dict(type="item.completed",item=dict(type="mcp_tool_call",server="video_understanding",
        status="completed",tool=tool,arguments=args,result=dict(content=[dict(type="text",text=json.dumps(data))]+blocks)))))
clip=str(Path.cwd()/"original.mp4")
assert Path(clip).read_bytes()==b"x"
emit("get_metadata",dict(path=clip),dict(duration_seconds=10,has_audio=False,source_ref="mock"))
emit("video_view",dict(source_ref="mock",start=0,end=10,modalities=["frames"],fps=4),
    dict(next_cursor=None,window_seconds=[0,10],frame_count=40),[dict(type="image")]*40)
print(json.dumps(dict(type="turn.completed",usage=dict(input_tokens=90,cached_input_tokens=50,output_tokens=10))))
decision=dict(outcome="done",watched_full_video=True,ai_description="A bouncing dot",evidence="0s fade, 5s bounce, 9s logo",
    tags=[dict(category_id=${ctx.category},name="Bounce",confidence=0.95,evidence="At 5s the dot rebounds.")],
    moments=[dict(title="Rebound",start_ms=4000,end_ms=6000,description="A dot springs back.",
      tags=["Style/Bounce"],confidence=0.94,sound_cue="",evidence="Arc changes direction at 5s")],
    coverage=dict(duration_ms=10000,has_audio=False,audio_status="absent",windows=[
        dict(start_ms=0,end_ms=10000,frames=True,audio=False,fps=4,pages=1,pagination_complete=True,detail=False)]))
Path(sys.argv[sys.argv.index("-o")+1]).write_text(json.dumps(decision))
`,
    { mode: 0o700 },
  )
  const { stdout } = await promisify(execFile)(
    python.trim(),
    [
      '-B',
      worker,
      String(run.id),
      '--owner',
      'test',
      '--systemic-limit',
      '1',
      '--retries',
      '0',
      '--max-videos',
      '1',
      '--input-price',
      '2',
      '--cached-input-price',
      '1',
      '--output-price',
      '3',
      '--state-dir',
      ctx.dataDir,
    ],
    {
      timeout: 30000,
      env: { PATH: ctx.dataDir, HOME: ctx.dataDir, MOTIONBASE_TOKEN: token, MOTIONBASE_URL: ctx.baseUrl },
    },
  )
  assert(!stdout.includes(token))
  assert.match(stdout, /usage_limit/)
  assert.equal(summary(db, run.id).counts.failed, 0)
  const r = report(db, run.id, { state: 'moments' })
  assert.equal(r.run.counts.review, 1, stdout)
  assert.equal(r.items[0].file_id, id)
  assert.equal(r.run.moments.pending, 1)
  assert.equal(r.audit.unresolved_moment_labels, 1)
  assert.equal(r.audit.coverage.complete, 1)
  assert.equal(r.run.usage.estimated_cost_usd, 0.00016)
  assert.equal(r.run.usage.total_tokens, 100)
  assert.equal(r.run.usage.cost_usd, null)
})

test('preflight warnings cover setup, locked vocabulary, disabled Moments and missing durations', async (t) => {
  const ctx = await fixture(t)
  const { db } = ctx
  addFile(ctx, 'unknown.mp4', { duration: null })
  db.prepare("UPDATE tag_categories SET catalog_policy='locked' WHERE name='Style'").run()
  const { data, status } = await ctx.post('/api/catalog/preview', { generate_moments: true })
  assert.equal(status, 200)
  for (const text of [
    'style guide',
    'Brand has no tags',
    'Style is locked and has no tags',
    'Style has no description',
    'cataloging only token',
    'Moments are off',
    'Missing duration for 1',
  ])
    assert(
      data.warnings.some((w) => w.includes(text)),
      text,
    )
  await ctx.post('/api/tokens', { name: 'Worker', catalog_only: true })
  assert(!planSelection(db, {}).preview.warnings.some((w) => /token|Moments/.test(w)))
  assert.throws(() => startRun(db, { name: 'Check', generate_moments: true }), /off|disabled/i)
})

test('missing originals spend zero, skip retries and remain eligible for the next run', async (t) => {
  const ctx = await fixture(t)
  const { db } = ctx
  const id = addFile(ctx, 'absent.mp4', { filepath: ctx.mediaDir + '/absent.mp4' })
  const run = startRun(db, { name: 'Missing', token_budget: 100, cost_budget: 1, failure_limit: 1 })
  const failure = claim(db, run.id, agent, 'one', ctx.baseUrl)
  assert.equal(failure.failure_code, 'media_changed')
  assert.match(failure.pause_reason, /consecutive failures/)
  const retry = control(db, run.id, 'retry', by)
  assert.equal(retry.retryable_failures, 0)
  assert.equal(retry.counts.failed, 1)
  assert.equal(retry.usage.remaining_usd, 1)
  assert.equal(retry.usage.total_tokens, 0)
  assert.equal(control(db, run.id, 'resume', by).usage.remaining_tokens, 100)
  writeFileSync(ctx.mediaDir + '/absent.mp4', 'x')
  assert.deepEqual(planSelection(db, {}).preview.selected_ids, [id])
})

test('resume reconciles only unmetered spend, audits it and stops again on a new unknown', async (t) => {
  const ctx = await fixture(t)
  const { db } = ctx
  addFile(ctx, 'budget.mp4')
  const run = startRun(db, { name: 'Incomplete', token_budget: 50, cost_budget: 2 })
  const fail = { outcome: 'failed', watched_full_video: false, tags: [], tokens: 5, usage: { unknown_attempts: 1 } }
  assert.match(delivered(ctx, run)(fail).pause_reason, /unknown.*Resume/)
  control(db, run.id, 'retry', by)
  const resume = (reconcile) => control(db, run.id, 'resume', by, { token_budget: 60, reconcile })
  assert.throws(() => resume(), /Raising the limit/)
  assert.throws(() => resume({ tokens: { count: 1, amount: -5 } }), /Invalid/)
  const reconcile = { tokens: { count: 1, amount: 20 }, usd: { count: 1, amount: 0.25 } }
  const r = resume(reconcile)
  assert.equal(r.usage.remaining_tokens, 35)
  assert.equal(r.usage.remaining_usd, 1.75)
  assert.equal(r.usage.total_tokens, 5)
  const log = db.prepare("SELECT after_json FROM agent_activity WHERE action='catalog.resume'").get()
  assert.deepEqual(JSON.parse(log.after_json).reconcile, reconcile)
  assert.match(delivered(ctx, run)(fail).pause_reason, /unknown/)
  assert.equal(summary(db, run.id).usage.unreconciled_tokens, 1)
})

test('preview excludes queued, leased and retryable overlaps and claim checks legacy queues', async (t) => {
  const ctx = await fixture(t)
  const { db } = ctx
  const ids = [1, 2, 3].map((n) => addFile(ctx, n + '.mp4'))
  const run = startRun(db, { name: 'First' })
  delivered(ctx, run)({ outcome: 'failed', tags: [], watched_full_video: false })
  claim(db, run.id, agent, 'first', ctx.baseUrl)
  const next = addFile(ctx, 'other.mp4')
  const preview = planSelection(db, { exclude_completed: false }).preview
  assert.deepEqual(preview.selected_ids, [next])
  assert.deepEqual(
    preview.overlaps,
    ids.map((file_id) => ({ file_id, run_id: run.id })),
  )
  assert.match(preview.warnings.join(' '), /outstanding/i)
  const other = startRun(db, { name: 'Second' })
  db.prepare(
    `INSERT INTO catalog_items(run_id,file_id,revision,filename)
    SELECT ?,file_id,revision,filename FROM catalog_items WHERE run_id=?`,
  ).run(other.id, run.id)
  for (const id of ids) {
    const taken = claim(db, other.id, agent, 'other', ctx.baseUrl)
    assert.equal(taken.failure_code, 'overlap')
    assert.equal(taken.file_id, id)
  }
  assert.equal(summary(db, other.id).retryable_failures, 0)
  assert.equal(claim(db, other.id, agent, 'other', ctx.baseUrl).file_id, next)
})

test('replacement clears old catalog links, retains human tags and protects newer confirmations from undo', async (t) => {
  const ctx = await fixture(t)
  const { db, category } = ctx
  const id = addFile(ctx, 'replace.mp4')
  db.prepare("UPDATE tag_categories SET selection='single' WHERE id=?").run(category)
  const first = startRun(db, { name: 'Original' })
  delivered(ctx, first)({})
  const human = db
    .prepare("INSERT INTO tags(category_id,name) SELECT id,'Kept' FROM tag_categories WHERE name='Brand'")
    .run().lastInsertRowid
  db.prepare("INSERT INTO file_tags(file_id,tag_id,source) VALUES(?,?,'user')").run(id, human)
  db.prepare('UPDATE files SET media_rev=media_rev+1 WHERE id=?').run(id)
  assert.equal(summary(db, first.id).applied, 0)
  const fresh = startRun(db, { name: 'Replacement' })
  const tags = [{ category_id: category, name: 'Glide', confidence: 1 }]
  assert.deepEqual(delivered(ctx, fresh)({ tags }).added, ['Style / Glide'])
  assert.deepEqual(planSelection(db, {}).preview.selected_ids, [])
  const later = startRun(db, { name: 'Confirmation', exclude_completed: false })
  assert.deepEqual(delivered(ctx, later)({ tags }).existing, ['Style / Glide'])
  control(db, first.id, 'undo', by)
  control(db, fresh.id, 'undo', by)
  assert.equal(summary(db, later.id).applied, 1)
  assert.equal(db.prepare("SELECT catalog_revision FROM file_tags WHERE source='agent'").get().catalog_revision, 2)
  assert.equal(db.prepare("SELECT tag_id FROM file_tags WHERE source='user'").get().tag_id, human)
})

test('bulk approval groups names, checks every score and conflict, and requires a current preview', async (t) => {
  const ctx = await fixture(t)
  const { db, category } = ctx
  const ids = Array.from({ length: 6 }, (_, i) => addFile(ctx, i + '.mp4'))
  db.prepare("UPDATE tag_categories SET selection='single' WHERE id=?").run(category)
  const other = db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Other')").run(category).lastInsertRowid
  const human = db.prepare("INSERT INTO file_tags(file_id,tag_id,source) VALUES(?,?,'user')")
  human.run(ids[4], other)
  const run = startRun(db, { name: 'Approve', quality: { approve_new: true } })
  for (const confidence of [0.9, 1, 0.89, null, 1, 1])
    delivered(ctx, run)({ tags: [{ category_id: category, name: 'Pop', confidence }], ai_description: '  ' })
  human.run(ids[5], other)
  const approve = (body) => ctx.post('/api/catalog/' + run.id + '/approve-reviews', { min_confidence: 0.9, ...body })
  const preview = (await approve({ dry_run: true })).data
  assert.deepEqual(
    preview.clips.map((c) => c.file_id),
    ids.slice(0, 2),
  )
  assert.deepEqual(preview.new_names, [{ label: 'Style / Pop', count: 2 }])
  assert.equal(preview.descriptions, 0)
  assert.equal(summary(db, run.id).counts.review, 6)
  assert.equal(summary(db, run.id).applied, 0)
  assert.equal((await approve({ dry_run: false })).status, 409)
  db.prepare('UPDATE files SET media_rev=2 WHERE id=?').run(ids[1])
  assert.equal((await approve({ dry_run: false, preview_hash: preview.preview_hash })).status, 409)
  assert.equal(summary(db, run.id).applied, 0)
  const { data } = await approve({ dry_run: true })
  assert.equal((await approve({ dry_run: false, preview_hash: data.preview_hash })).status, 200)
  assert.equal(summary(db, run.id).applied, 1)
  assert.equal(summary(db, run.id).counts.review, 5)
})

test('reconciliation stays valid after retrying a reconciled unknown-usage clip', async (t) => {
  const ctx = await fixture(t)
  const { db } = ctx
  addFile(ctx, 'retry.mp4')
  const run = startRun(db, { name: 'Retry', token_budget: 50 })
  const fail = { outcome: 'failed', watched_full_video: false, tags: [], usage: { unknown_attempts: 1 } }
  delivered(ctx, run)(fail)
  control(db, run.id, 'retry', by)
  control(db, run.id, 'resume', by, { token_budget: 60, reconcile: { tokens: { count: 1, amount: 20 } } })
  const ok = { outcome: 'failed', watched_full_video: false, tags: [], tokens: 5 }
  delivered(ctx, run)(ok)
  const usage = summary(db, run.id).usage
  assert.equal(usage.unreconciled_tokens, 0)
  assert.equal(usage.remaining_tokens, 35)
})

test('claim allows completed work only when the run set exclude_completed to false', async (t) => {
  const ctx = await fixture(t)
  const { db } = ctx
  const id = addFile(ctx, 'again.mp4')
  const first = startRun(db, { name: 'First' })
  delivered(ctx, first)({})
  const repeat = startRun(db, { name: 'Repeat', exclude_completed: false })
  assert.equal(claim(db, repeat.id, agent, 'repeat', ctx.baseUrl).file_id, id)
})
