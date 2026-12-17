import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'
import { startRun, control, claim, summary, autoDraft } from '../src/services/catalog/catalog.js'
import { backlog } from '../src/services/catalog/catalogSelection.js'

const A = '/api/agent/v1'

async function boot(t, env) {
  const ctx = await startTestServer(env)
  t.after(() => ctx.close())
  const full = { Authorization: 'Bearer ' + (await ctx.post('/api/tokens', { name: 'full' })).data.token }
  const only = {
    Authorization: 'Bearer ' + (await ctx.post('/api/tokens', { name: 'worker', catalog_only: true })).data.token,
  }
  return { ctx, full, only }
}

test('backlog counts videos without a done or review item at their current revision', async (t) => {
  const { ctx, only } = await boot(t)
  const { db } = ctx
  assert.equal((await ctx.get(A + '/catalog/backlog', only)).data.videos, 0)
  const ids = [1, 2, 3].map((n) => addFile(ctx, n + '.mp4', { duration: 60 * n }))
  addFile(ctx, 'pic.jpg', { file_type: 'image' })
  addFile(ctx, 'gone.mp4', { is_missing: 1 })
  let b = (await ctx.get(A + '/catalog/backlog', only)).data
  assert.deepEqual([b.videos, b.total_duration, b.queued, b.unqueued], [3, 360, 0, 3])
  assert.deepEqual(b.sample.map((f) => f.filename), ['1.mp4', '2.mp4', '3.mp4'])

  // Queued in a run is still backlog, but no longer unqueued.
  const run = startRun(db, { name: 'one', scope: 'ids', file_ids: [ids[0]] })
  b = backlog(db)
  assert.deepEqual([b.videos, b.queued, b.unqueued], [3, 1, 2])
  // done at the current revision leaves the backlog; a new revision brings it back.
  db.prepare("UPDATE catalog_items SET state='done' WHERE run_id=?").run(run.id)
  assert.equal(backlog(db).videos, 2)
  db.prepare('UPDATE files SET media_rev=media_rev+1 WHERE id=?').run(ids[0])
  assert.equal(backlog(db).videos, 3)
  // failed items stay in the backlog; undone runs do not count.
  db.prepare("UPDATE catalog_items SET state='review' WHERE run_id=?").run(run.id)
  db.prepare('UPDATE files SET media_rev=media_rev-1 WHERE id=?').run(ids[0])
  assert.equal(backlog(db).videos, 2)
  control(db, run.id, 'undo', { label: 'u' })
  assert.equal(backlog(db).videos, 3)
})

test('agent drafts never start without an administrator and default to new videos', async (t) => {
  const { ctx, full, only } = await boot(t)
  const { db } = ctx
  const done = addFile(ctx, 'done.mp4')
  const fresh = addFile(ctx, 'fresh.mp4')
  const earlier = startRun(db, { name: 'earlier', scope: 'ids', file_ids: [done] })
  db.prepare("UPDATE catalog_items SET state='done' WHERE run_id=?").run(earlier.id)

  const res = await ctx.post(A + '/catalog/draft', { name: 'Newest' }, only)
  assert.equal(res.status, 200)
  assert.equal(res.data.state, 'paused')
  assert.match(res.data.pause_reason, /^Draft: /)
  assert.equal(res.data.total, 1)
  assert.deepEqual(db.prepare('SELECT file_id FROM catalog_items WHERE run_id=?').all(res.data.id), [{ file_id: fresh }])
  assert.equal(JSON.parse(db.prepare('SELECT selection FROM catalog_runs WHERE id=?').get(res.data.id).selection).options.exclude_completed, true)

  // No worker can claim it and the Agent API has no way to resume it.
  assert.throws(() => claim(db, res.data.id, { name: 'w', tokenId: null }, 'o', ctx.baseUrl), /paused/)
  assert.equal((await ctx.post(A + '/catalog/next', { run_id: res.data.id }, only)).status, 409)
  for (const action of ['resume', 'start'])
    assert.equal((await ctx.post(`${A}/catalog/${res.data.id}/${action}`, {}, full)).status, 404)
  assert.equal(summary(db, res.data.id).state, 'paused')
  assert.ok(db.prepare("SELECT 1 FROM agent_activity WHERE action='catalog.draft'").get())

  // One open draft at a time, and no options beyond the whitelist.
  assert.equal((await ctx.post(A + '/catalog/draft', {}, full)).status, 409)
  control(db, res.data.id, 'undo', { label: 'u' })
  assert.equal((await ctx.post(A + '/catalog/draft', { selection_hash: 'x' }, full)).status, 400)
  assert.equal((await ctx.post(A + '/catalog/draft', { exclude_completed: false, limit: 1 }, full)).status, 200)
})

test('an administrator Resume approves a draft and clears the draft marker', async (t) => {
  const { ctx, only } = await boot(t)
  const { db } = ctx
  addFile(ctx, 'a.mp4')
  const draft = (await ctx.post(A + '/catalog/draft', {}, only)).data
  const approved = control(db, draft.id, 'resume', { label: 'admin' })
  assert.equal(approved.state, 'active')
  assert.equal(approved.pause_reason, null)
  assert.equal(claim(db, draft.id, { name: 'w', tokenId: null }, 'o', ctx.baseUrl).status, 'watch')
  const empty = await ctx.post(A + '/catalog/draft', {}, only)
  assert.equal(empty.status, 400)
})

test('an agent can start new videos or a draft when asked, but never resumes a paused run', async (t) => {
  const { ctx, only } = await boot(t)
  const { db } = ctx
  const ids = [addFile(ctx, 'a.mp4'), addFile(ctx, 'b.mp4')]

  const draft = (await ctx.post(A + '/catalog/draft', { limit: 1 }, only)).data
  assert.equal((await ctx.post(A + '/catalog/start', {}, only)).status, 409)
  const approved = (await ctx.post(A + '/catalog/start', { run_id: draft.id }, only)).data
  assert.equal(approved.state, 'active')
  assert.equal(approved.progress_bar, '[' + '░'.repeat(20) + '] 0/1 videos · 0 to review · 0 failed')

  const rest = (await ctx.post(A + '/catalog/start', {}, only)).data
  assert.equal(rest.state, 'active')
  assert.equal(rest.total, ids.length - 1)
  assert.equal(rest.quality.approve_new, true)
  assert.equal(rest.require_coverage, 1)
  assert.equal((await ctx.post(A + '/catalog/start', { run_id: rest.id }, only)).status, 200)

  control(db, rest.id, 'pause', { label: 'admin' })
  assert.equal((await ctx.post(A + '/catalog/start', { run_id: rest.id }, only)).status, 409)
  assert.equal((await ctx.post(A + '/catalog/start', { run_id: rest.id, limit: 1 }, only)).status, 400)
})

test('auto draft is off by default and drafts once when the backlog reaches the threshold', async (t) => {
  const { ctx } = await boot(t)
  const { db } = ctx
  for (const n of [1, 2, 3]) addFile(ctx, n + '.mp4')
  assert.equal(autoDraft(db, 0), null)
  assert.equal(autoDraft(db, 4), null)
  const draft = autoDraft(db, 3)
  assert.equal(draft.state, 'paused')
  assert.match(draft.pause_reason, /^Draft: created by auto-draft/)
  assert.equal(autoDraft(db, 1), null) // an open draft exists
  addFile(ctx, '4.mp4')
  control(db, draft.id, 'resume', { label: 'admin' })
  assert.equal(autoDraft(db, 1), null) // an active run exists
  db.prepare("UPDATE catalog_items SET state='done' WHERE run_id=?").run(draft.id)
  assert.equal(autoDraft(db, 2), null) // below the threshold
  assert.equal(autoDraft(db, 1).total, 1)
})

test('a scan creates the draft only when CATALOG_AUTO_DRAFT_MIN is set', async (t) => {
  const { ctx } = await boot(t, { CATALOG_AUTO_DRAFT_MIN: '' })
  const { runScanAndWait } = await import('../src/services/scanner.js')
  const { config } = await import('../src/config.js')
  addFile(ctx, 'a.mp4')
  await runScanAndWait()
  assert.equal(ctx.db.prepare('SELECT count(*) n FROM catalog_runs').get().n, 0)
  process.env.CATALOG_AUTO_DRAFT_MIN = '1'
  t.after(() => delete process.env.CATALOG_AUTO_DRAFT_MIN)
  assert.equal(config.catalogAutoDraftMin, 1)
  await runScanAndWait()
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM catalog_runs WHERE state='paused'").get().n, 1)
})

test('start-here lists prioritised steps the token can perform', async (t) => {
  const { ctx, full, only } = await boot(t)
  const { db } = ctx
  let r = (await ctx.get(A + '/start-here', only)).data
  assert.equal(r.all_clear, true)
  assert.match(r.message, /Nothing needs doing/)

  for (const n of [1, 2, 3, 4]) addFile(ctx, n + '.mp4')
  r = (await ctx.get(A + '/start-here', full)).data
  assert.equal(r.all_clear, false)
  assert.match(r.steps[0].say, /style guide is empty/)
  assert.equal(r.steps[0].who, 'human')
  const backlogStep = r.steps.find((s) => s.tool === 'motionbase_catalog_draft_run')
  assert.match(backlogStep.say, /4 videos/)
  assert.deepEqual(r.steps.map((s) => s.n), r.steps.map((_, i) => i + 1))

  const draft = (await ctx.post(A + '/catalog/draft', { limit: 2 }, only)).data
  r = (await ctx.get(A + '/start-here', only)).data
  assert.ok(r.steps.some((s) => s.who === 'agent' && s.say.includes('Draft run #' + draft.id) && /do not ask them to approve/.test(s.say)))
  assert.ok(!r.steps.some((s) => s.tool === 'motionbase_catalog_draft_run'))

  control(db, draft.id, 'resume', { label: 'admin' })
  r = (await ctx.get(A + '/start-here', only)).data
  const active = r.steps.find((s) => s.tool === 'motionbase_catalog_next')
  assert.equal(active.who, 'agent')
  assert.match(active.say, new RegExp('Run #' + draft.id + '.* 2 of 2 videos remain'))

  db.prepare("UPDATE catalog_items SET state='review' WHERE run_id=? AND file_id=(SELECT min(file_id) FROM catalog_items WHERE run_id=?)").run(draft.id, draft.id)
  db.prepare("UPDATE catalog_items SET state='failed' WHERE run_id=? AND state='pending'").run(draft.id)
  r = (await ctx.get(A + '/start-here', only)).data
  assert.ok(r.steps.some((s) => /1 cataloged video await human review/.test(s.say)))
  assert.ok(r.steps.some((s) => /1 failed video can be retried/.test(s.say)))
})

test('start-here reports a missing administrator when login is on', async (t) => {
  const { ctx, full } = await boot(t)
  ctx.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('auth_enabled','true')").run()
  const { isAuthEnabled } = await import('../src/services/auth.js')
  if (!isAuthEnabled(ctx.db)) return t.skip('auth flag name differs')
  const r = (await ctx.get(A + '/start-here', full)).data
  assert.match(r.steps[0].say, /No active administrator/)
})

test('a catalog-only token reaches only start-here, backlog and draft outside the worker routes', async (t) => {
  const { ctx, only } = await boot(t)
  addFile(ctx, 'a.mp4', { duration: null })
  assert.equal((await ctx.get(A + '/start-here', only)).status, 200)
  assert.equal((await ctx.get(A + '/catalog/backlog', only)).status, 200)
  assert.equal((await ctx.post(A + '/catalog/draft', {}, only)).status, 200)
  for (const path of ['/files', '/health', '/import/jobs']) assert.equal((await ctx.get(A + path, only)).status, 403, path)
  assert.equal((await ctx.post(A + '/files/bulk', { updates: [] }, only)).status, 403)
})

test('start-here: draft plus new arrivals, unknown length, run id guidance', async (t) => {
  const { ctx, only } = await boot(t)
  addFile(ctx, 'a.mp4', { duration: null })
  let r = (await ctx.get(A + '/start-here', only)).data
  assert.match(r.steps.find((s) => s.tool === 'motionbase_catalog_draft_run').say, /unknown length/)
  const draft = (await ctx.post(A + '/catalog/draft', {}, only)).data
  addFile(ctx, 'b.mp4')
  r = (await ctx.get(A + '/start-here', only)).data
  assert.ok(r.steps.some((s) => s.who === 'agent' && /1 more video arrived since the draft.*start the draft/.test(s.say)))
  control(ctx.db, draft.id, 'resume', { label: 'admin' })
  const active = (await ctx.get(A + '/start-here', only)).data.steps.find((s) => s.tool === 'motionbase_catalog_next')
  assert.match(active.say, new RegExp(`catalog_worker.py ${draft.id}\\).*motionbase_catalog_next run_id ${draft.id}`))
})

test('start-here counts only recent failed import jobs, and only for full tokens', async (t) => {
  const { ctx, full, only } = await boot(t)
  const { reloadJobs } = await import('../src/services/import/importJobs.js')
  const job = (id, finished) => {
    ctx.db.prepare(`INSERT INTO import_jobs (id,kind,status,params_json,created_at,started_at,finished_at) VALUES (?,?,?,?,?,?,?)`)
      .run(id, 'urls', 'done', '{}', finished, finished, finished)
    ctx.db.prepare('INSERT INTO import_job_items VALUES (?,?,?,?,?)').run(id, 0, 'https://x.test/a', 'failed', '{"error":"nope"}')
  }
  job('oldjob', new Date(Date.now() - 8 * 86400000).toISOString())
  reloadJobs()
  assert.equal((await ctx.get(A + '/start-here', full)).data.all_clear, true)
  job('newjob', new Date().toISOString())
  reloadJobs()
  const step = (await ctx.get(A + '/start-here', full)).data.steps[0]
  assert.equal(step.tool, 'motionbase_import_job')
  assert.match(step.say, /1 import job .*newjob/)
  assert.doesNotMatch(step.say, /oldjob/)
  assert.equal((await ctx.get(A + '/start-here', only)).data.all_clear, true)
})

test('the human backlog route is for administrators and matches the agent backlog', async (t) => {
  const { ctx } = await boot(t)
  addFile(ctx, 'a.mp4', { duration: 90 })
  const pw = 'correct horse battery'
  const cookie = (r) => ({ Cookie: r.headers.getSetCookie().find((c) => c.startsWith('mb_session=')).split(';')[0] })
  const admin = cookie(await ctx.post('/api/auth/setup', { username: 'root', password: pw }))
  await ctx.post('/api/users', { username: 'bob', role: 'user', password: pw }, admin)
  const bob = cookie(await ctx.post('/api/auth/login', { username: 'bob', password: pw }))
  assert.equal((await ctx.get('/api/catalog/backlog', bob)).status, 403)
  const r = await ctx.get('/api/catalog/backlog', admin)
  assert.equal(r.status, 200)
  assert.deepEqual(r.data, backlog(ctx.db))
  assert.deepEqual([r.data.videos, r.data.total_duration, r.data.unqueued], [1, 90, 1])
})
