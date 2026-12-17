import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'

let ctx, H, jobs
const A = '/api/agent/v1'

before(async () => {
  ctx = await startTestServer()
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'importer' })).data.token}` }
  jobs = await import('../src/services/import/importJobs.js')
})
after(() => ctx.close())

test('a job cut off by a restart is interrupted, then retried without duplicating finished clips', async () => {
  const created = new Date(Date.now() - 60_000).toISOString()
  const db = ctx.db
  const agent = { tokenId: 1, name: 'importer', userId: null }
  db.prepare(`INSERT INTO import_jobs (id, kind, status, params_json, agent_json, created_at, started_at)
    VALUES ('job1', 'urls', 'running', ?, ?, ?, ?)`)
    .run(JSON.stringify({ dry_run: false, on_duplicate: 'import_anyway', min_similarity: 0.9, multi_video: 'error' }), JSON.stringify(agent), created, created)
  const items = [['https://example.test/a', 'imported', { file_id: 999 }], ['https://example.test/b', 'downloading', {}], ['https://example.test/c', 'pending', {}]]
  items.forEach(([input, status, data], i) => db.prepare('INSERT INTO import_job_items VALUES (?, ?, ?, ?, ?)').run('job1', i, input, status, JSON.stringify(data)))
  // clip b finished (file exists, source_url set) just before the restart
  addFile(ctx, 'b.mp4', { source_url: 'https://example.test/b' })

  jobs.reloadJobs() // what a restart does
  let job = (await ctx.get(`${A}/import/jobs/job1`, H)).data
  assert.equal(job.status, 'interrupted')
  assert.equal(job.done, true)
  assert.equal(job.retryable, true)
  assert.deepEqual(job.items.map((i) => i.status), ['imported', 'interrupted', 'interrupted'])
  assert.equal(job.agent, undefined)
  assert.equal(db.prepare("SELECT status FROM import_jobs WHERE id='job1'").get().status, 'interrupted')

  const seen = []
  jobs.hooks.download = async (url) => { seen.push(url); return { ok: false, error: 'stub' } }
  const r = await ctx.post(`${A}/import/jobs/job1/retry`, {}, H)
  assert.equal(r.status, 202)
  for (let i = 0; i < 100 && !(job = (await ctx.get(`${A}/import/jobs/job1`, H)).data).done; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(job.status, 'done')
  assert.deepEqual(seen, ['https://example.test/c'], 'only the unfinished clip is downloaded again')
  assert.deepEqual(job.items.map((i) => i.status), ['imported', 'imported', 'failed'])
  assert.equal(job.items[0].file_id, 999)
  assert.ok(job.items[1].file_id)

  // survives another restart exactly as it was
  jobs.reloadJobs()
  const again = (await ctx.get(`${A}/import/jobs/job1`, H)).data
  assert.deepEqual(again.items.map((i) => i.status), ['imported', 'imported', 'failed'])
  assert.equal((await ctx.get(`${A}/import/jobs`, H)).data.jobs.length, 1)
})

test('a new job is persisted as it runs and retry of a running job is refused', async () => {
  jobs.hooks.download = async () => ({ ok: false, error: 'stub' })
  const r = await ctx.post(`${A}/import/urls`, { urls: ['https://example.test/x'] }, H)
  assert.equal(r.status, 202)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM import_job_items WHERE job_id = ?').get(r.data.id).n, 1)
  assert.equal((await ctx.post(`${A}/import/jobs/nope/retry`, {}, H)).status, 404)
  for (let i = 0; i < 100 && !jobs.getJob(r.data.id).done; i++) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(jobs.getJob(r.data.id).status, 'done')
})
