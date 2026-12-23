import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { startTestServer, addFile, hasFfmpeg } from './helpers.js'

let ctx, db, tagger, queue, providers, catalog, cat, brand
let calls, reply
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers })
const answer = (over = {}) => ({
  title: 'Circle Grows: Loop / Study', ai_description: 'A single red circle grows from the centre of a plain background until it fills it.',
  evidence: 'At 0.5 s the circle is small, at 1 s it is larger and at 1.9 s it fills the frame.',
  tags: [{ category_id: cat, name: 'circle', confidence: 0.95, evidence: 'visible at 0.5 s' }], moments: [], ...over,
})
const openai = (a) => json({ choices: [{ message: { content: JSON.stringify(a) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } })

let n = 0
function clip(name = `clip${++n}.mp4`) {
  const filepath = path.join(ctx.mediaDir, name)
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=2', '-pix_fmt', 'yuv420p', filepath])
  assert.equal(r.status, 0)
  return addFile(ctx, name, { filepath, duration: 2 })
}
const row = (id) => db.prepare('SELECT * FROM files WHERE id=?').get(id)
const state = async (id) => (await ctx.get(`/api/files/${id}/ai`)).data
const configure = (body) => ctx.api('PUT', '/api/ai/config', body)

before(async () => {
  ctx = await startTestServer()
  db = ctx.db
  tagger = await import('../src/services/ai/tagger.js')
  queue = await import('../src/services/ai/queue.js')
  providers = await import('../src/services/ai/providers.js')
  catalog = await import('../src/services/catalog/catalog.js')
  cat = Number(db.prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Shape','suggest')").run().lastInsertRowid)
  db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Circle'),(?,'Square')").run(cat, cat)
  brand = Number(db.prepare("INSERT INTO tag_categories(name,catalog_policy,selection) VALUES('Mood','locked','single')").run().lastInsertRowid)
  db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Calm'),(?,'Loud')").run(brand, brand)
  db.prepare("INSERT INTO transcripts(file_id,text) SELECT id,'' FROM files").run()
})
after(() => ctx?.close())
beforeEach(async () => {
  calls = []
  reply = () => openai(answer())
  providers.hooks.pollMs = 1
  providers.hooks.fetch = async (url, init) => { calls.push({ url: String(url), init, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body }); return reply(String(url), init) }
  db.prepare("UPDATE catalog_items SET state='failed',failure_code='cancelled',lease=NULL WHERE state IN ('pending','watching')").run()
  assert.equal((await configure({ engine: 'api', provider: 'local', base_url: 'http://10.0.0.5:11434', model: 'test-vision', auto_tag: false, paused: false, rename: true, max_frames: 4 })).status, 200)
})
const skip = !hasFfmpeg && 'ffmpeg not installed'

test('tags with a local OpenAI-compatible server: frames sent, tags and name applied, honest coverage, full undo', { skip }, async () => {
  const id = clip('raw_upload.mp4')
  assert.equal((await ctx.post('/api/ai/tag', { file_ids: [id] })).data.queued, 1)
  assert.equal(await tagger.tagOne(db), true)
  assert.equal(calls[0].url, 'http://10.0.0.5:11434/v1/chat/completions')
  assert.equal(calls[0].init.headers.Authorization, undefined)
  assert.equal(calls[0].body.messages[0].content.filter((c) => c.type === 'image_url').length, 4)
  const f = row(id)
  assert.equal(f.filename, 'Circle Grows Loop Study.mp4')
  assert.ok(existsSync(f.filepath) && !existsSync(path.join(ctx.mediaDir, 'raw_upload.mp4')))
  assert.ok(f.reviewed_at)
  const s = await state(id)
  assert.equal(s.status, 'done')
  assert.deepEqual(s.viewing, { source: 'sampled', method: 'frames', frame_count: 4, status: 'unverifiable' })
  assert.equal(db.prepare('SELECT watched_full_video w FROM catalog_items WHERE file_id=?').get(id).w, 0)
  const undo = (await ctx.get(`/api/catalog/${s.run_id}/undo-preview`)).data
  assert.deepEqual(undo.restore_names, [{ file_id: id, from: 'Circle Grows Loop Study.mp4', to: 'raw_upload.mp4' }])
  assert.equal((await ctx.post(`/api/catalog/${s.run_id}/undo`, { confirm: true, undo_hash: undo.undo_hash })).status, 200)
  assert.equal(row(id).filename, 'raw_upload.mp4')
  assert.ok(existsSync(path.join(ctx.mediaDir, 'raw_upload.mp4')))
  assert.equal(row(id).reviewed_at, null)
})

test('names: a person\'s name stays, a taken name gets a number, and the setting turns it off', { skip }, async () => {
  const mine = clip(), a = clip(), b = clip(), off = clip()
  await ctx.patch('/api/files/' + mine, { filename: 'My own name' })
  reply = () => openai(answer({ title: 'Same Name' }))
  await ctx.post('/api/ai/tag', { file_ids: [mine, a, b] })
  for (let i = 0; i < 3; i++) await tagger.tagOne(db)
  assert.equal(row(mine).filename, 'My own name.mp4')
  assert.deepEqual([a, b].map((id) => row(id).filename), ['Same Name.mp4', 'Same Name (2).mp4'])
  await configure({ rename: false })
  const before = row(off).filename
  await ctx.post('/api/ai/tag', { file_ids: [off] })
  await tagger.tagOne(db)
  assert.equal(row(off).filename, before)
})

test('suggestions wait on the review page until accepted or dismissed; marking reviewed never drops them', { skip }, async () => {
  const id = clip(), other = clip()
  reply = () => openai(answer({ tags: [
    { category_id: cat, name: 'Hexagon', confidence: 0.9, evidence: 'at 1 s' }, { category_id: cat, name: 'Circle', confidence: 0.9, evidence: 'at 1 s' },
    { category_id: brand, name: 'Calm', confidence: 0.5, evidence: '' }, { category_id: brand, name: 'Loud', confidence: 0.4, evidence: '' },
    { category_id: brand, name: 'Invented', confidence: 1, evidence: '' }, { category_id: 9999, name: 'Nope', confidence: 1, evidence: '' }] }))
  await ctx.post('/api/ai/tag', { file_ids: [id, other] })
  await tagger.tagOne(db); await tagger.tagOne(db)
  const s = await state(id)
  assert.equal(s.status, 'review')
  assert.deepEqual(s.proposals.map((p) => p.name).sort(), ['Calm', 'Hexagon'], 'locked, unknown and second single picks are dropped')
  // still listed when a person had already reviewed the video before
  db.prepare("UPDATE files SET reviewed_at='2020-01-01',reviewed_by='user' WHERE id=?").run(id)
  assert.ok((await ctx.get('/api/files?view=inbox&limit=500')).data.files.some((f) => f.id === id))
  const choices = s.proposals.map((p) => (p.name === 'Hexagon' ? 'accept' : 'skip'))
  assert.equal((await ctx.post(`/api/files/${id}/ai-review`, { run_id: s.run_id, choices })).status, 200)
  const names = (await ctx.get('/api/files/' + id)).data.tags.map((t) => t.name)
  assert.ok(names.includes('Hexagon') && names.includes('Circle') && !names.includes('Calm'))
  assert.equal((await state(id)).status, 'done')
  await ctx.post('/api/files/bulk', { file_ids: [other], mark_reviewed: true })
  await ctx.api('PATCH', '/api/files/' + other, { mark_reviewed: true })
  const open = await state(other)
  assert.equal(open.status, 'review'); assert.equal(open.proposals.length, 2)
  assert.ok((await ctx.get('/api/files?view=inbox&limit=500')).data.files.some((f) => f.id === other))
  await ctx.post(`/api/files/${other}/ai-review`, { run_id: open.run_id, decline: true })
  assert.equal((await state(other)).status, 'done')
  assert.ok(!(await ctx.get('/api/files/' + other)).data.tags.some((t) => t.name === 'Calm'))
})

test('a bad key or an outage stops the queue without failing the video; three bad answers stop it too', { skip }, async () => {
  const id = clip()
  await ctx.post('/api/ai/tag', { file_ids: [id] })
  reply = () => json({ error: { message: 'Incorrect API key' } }, 401)
  assert.equal(await tagger.tagOne(db), false)
  assert.equal((await state(id)).status, 'waiting')
  let s = (await ctx.get('/api/ai/status')).data
  assert.match(s.problem, /Incorrect API key/); assert.equal(s.retry_at, null)
  await configure({ paused: false })
  assert.equal((await ctx.get('/api/ai/status')).data.problem, null)
  reply = () => json({ error: { message: 'slow down' } }, 429, { 'retry-after': '30' })
  assert.equal(await tagger.tagOne(db), false)
  s = (await ctx.get('/api/ai/status')).data
  assert.ok(s.retry_at > Date.now() + 20000 && s.retry_at < Date.now() + 40000)
  await configure({ paused: false })
  reply = () => openai('not an object')
  await ctx.post('/api/ai/tag', { file_ids: [id, clip(), clip()] })
  assert.equal(await tagger.tagOne(db), true)
  assert.equal(await tagger.tagOne(db), true)
  assert.equal(await tagger.tagOne(db), false)
  assert.match((await ctx.get('/api/ai/status')).data.problem, /Three videos in a row/)
  const failed = (await ctx.get('/api/ai/queue')).data.failed.find((f) => f.id === id)
  assert.match(failed.reason.detail, /format MotionBase needs/)
  // Try again replaces the failure
  await configure({ paused: false }); reply = () => openai(answer({ title: 'Retry Works' }))
  await ctx.post('/api/ai/tag', { file_ids: [id] })
  await tagger.tagOne(db)
  assert.equal((await state(id)).status, 'done')
  assert.ok(!(await ctx.get('/api/ai/queue')).data.failed.some((f) => f.id === id))
})

test('declining keeps the file as it was, a suggested name can be refused, and filtered videos can be queued', { skip }, async () => {
  await ctx.api('PUT', '/api/settings', { agent_requires_confirmation: true })
  try {
    const [a, b] = [clip('decline_a.mp4'), clip('decline_b.mp4')]
    assert.equal((await ctx.post('/api/ai/tag', { filters: { search: 'decline_' } })).data.queued, 2)
    await tagger.tagOne(db); await tagger.tagOne(db)
    const review = (id, body) => ctx.post(`/api/files/${id}/ai-review`, body)
    assert.equal((await review(a, { run_id: (await state(a)).run_id, decline: true })).status, 200)
    assert.equal(row(a).filename, 'decline_a.mp4')
    assert.equal(db.prepare('SELECT count(*) n FROM file_tags WHERE file_id=?').get(a).n, 0)
    assert.equal((await review(b, { run_id: (await state(b)).run_id, keep_name: true })).data.added.length, 1)
    assert.equal(row(b).filename, 'decline_b.mp4')
  } finally { await ctx.api('PUT', '/api/settings', { agent_requires_confirmation: false }) }
})

test('never tag: removed from the queue, skipped everywhere, and reversible', { skip }, async () => {
  await configure({ auto_tag: true })
  const a = clip(), b = clip()
  assert.equal(queue.autoQueue(db), 2)
  assert.equal(queue.autoQueue(db), 0, 'queued once')
  assert.equal((await ctx.patch('/api/files/' + a, { no_ai: true })).data.no_ai, 1)
  assert.deepEqual((await ctx.get('/api/ai/queue')).data.waiting.map((f) => f.id), [b])
  assert.equal((await ctx.post('/api/ai/tag', { file_ids: [a] })).status, 409)
  assert.equal((await state(a)).no_ai, true)
  assert.throws(() => catalog.agentStart(db, { scope: 'ids', file_ids: [a] }, { name: 'bot', tokenId: null }), /No available videos/)
  await ctx.patch('/api/files/' + a, { no_ai: false })
  assert.equal((await ctx.post('/api/ai/tag', { file_ids: [a] })).data.queued, 1)
})

test('auto tagging only picks up videos that arrive after it was turned on', { skip }, async () => {
  const old = clip()
  await configure({ auto_tag: true })
  const fresh = clip()
  assert.equal(queue.autoQueue(db), 1)
  assert.equal((await state(old)).status, 'none')
  assert.equal((await state(fresh)).status, 'waiting')
})

test('"tag this now" goes ahead of the queue', { skip }, async () => {
  const [a, b, c] = [clip(), clip(), clip()]
  await ctx.post('/api/ai/tag', { file_ids: [a, b, c] })
  assert.deepEqual((await ctx.post('/api/ai/tag', { file_ids: [c] })).data, { queued: 0, already: 1, skipped: 0 })
  assert.equal((await ctx.get('/api/ai/queue')).data.waiting[0].id, c)
})

test('the API key is stored apart, never returned, and dropped when the server changes', async () => {
  let r = await configure({ provider: 'openai', base_url: '', api_key: 'sk-secret-1' })
  assert.equal(r.data.has_key, true)
  for (const url of ['/api/ai/config', '/api/ai/status', '/api/settings', '/api/admin/audit']) assert.ok(!JSON.stringify((await ctx.get(url)).data).includes('sk-secret-1'), url)
  assert.ok(!db.prepare("SELECT value FROM settings").all().some((s) => s.value.includes('sk-secret-1')))
  r = await configure({ base_url: 'https://elsewhere.example/v1' })
  assert.equal(r.data.has_key, false)
  assert.match(r.data.not_ready, /API key/)
  assert.equal((await configure({ base_url: 'file:///etc/passwd' })).status, 400)
  assert.equal((await configure({ surprise: 1 })).status, 400)
})

test('Gemini gets the whole file and the upload is deleted; Claude gets images in its own format', { skip }, async () => {
  const id = clip(), id2 = clip()
  await configure({ provider: 'gemini', base_url: '', api_key: 'g-key', model: 'gemini-test' })
  reply = (url, init) => {
    if (url.endsWith('/upload/v1beta/files')) return json({}, 200, { 'x-goog-upload-url': 'https://up.example/1' })
    if (url === 'https://up.example/1') return json({ file: { name: 'files/x', uri: 'https://g/files/x', state: 'PROCESSING' } })
    if (init.method === 'DELETE') return json({})
    if (url.endsWith('/v1beta/files/x')) return json({ name: 'files/x', uri: 'https://g/files/x', state: 'ACTIVE' })
    return json({ steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: JSON.stringify(answer({ title: 'Gem' })) }] }], usage: { total_input_tokens: 5, total_output_tokens: 6 } })
  }
  await ctx.post('/api/ai/tag', { file_ids: [id] })
  await tagger.tagOne(db)
  const ask = calls.find((c) => c.url.endsWith('/v1beta/interactions')).body
  assert.equal(ask.store, false)
  assert.deepEqual(ask.input[0], { type: 'video', uri: 'https://g/files/x', mime_type: 'video/mp4', processing: { type: 'static', fps: 4 } })
  assert.equal(calls.at(-1).init.method, 'DELETE')
  assert.equal((await state(id)).viewing.method, 'video')
  await configure({ provider: 'anthropic', api_key: 'a-key', model: 'claude-test' })
  reply = () => json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer({ title: 'Cla' })) }], usage: { input_tokens: 9, output_tokens: 1 } })
  await ctx.post('/api/ai/tag', { file_ids: [id2] })
  await tagger.tagOne(db)
  const c = calls.at(-1)
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages')
  assert.equal(c.init.headers['anthropic-version'], '2026-10-21')
  assert.equal(c.body.temperature, undefined)
  assert.equal(c.body.messages[0].content.filter((x) => x.type === 'image').length, 4)
  assert.equal((await state(id2)).status, 'done')
})

test('the worker gets the app queue only when chosen, and connected agents keep the strict viewing rule', { skip }, async () => {
  const id = clip()
  const { token } = (await ctx.post('/api/tokens', { name: 'worker', catalog_only: true })).data
  const H = { Authorization: 'Bearer ' + token }
  await ctx.post('/api/ai/tag', { file_ids: [id] })
  const run = (await ctx.get('/api/agent/v1/catalog', H)).data.find((r) => r.app && r.counts.pending)
  assert.equal(run.state, 'paused')
  assert.equal((await ctx.post('/api/agent/v1/catalog/next', { run_id: run.id }, H)).status, 409)
  await configure({ engine: 'worker', worker_ai: { claude: { model: 'opus', effort: 'low' } } })
  for (const bad of [{ claude: { model: '--flag' } }, { claude: { effort: 'huge' } }, { other: {} }, []])
    assert.equal((await configure({ worker_ai: bad })).status, 400)
  assert.match((await ctx.get('/api/ai/status')).data.problem, /not connected/)
  assert.equal((await ctx.post('/api/agent/v1/catalog/heartbeat', { owner: 'box', runner: 'codex', model: 'm', state: 'idle' }, H)).status, 200)
  assert.equal((await ctx.get('/api/ai/status')).data.problem, null)
  assert.equal((await ctx.get('/api/ai/config')).data.workers[0].online, true)
  const v = (await ctx.post('/api/agent/v1/catalog/next', { run_id: run.id }, H)).data
  assert.equal(v.file_id, id); assert.equal(v.sampling_allowed, true); assert.deepEqual(v.worker_ai, { claude: { model: 'opus', effort: 'low' } }); assert.match(v.naming_rule, /Brand/)
  await catalog.control(db, run.id, 'pause', { label: 't' })
  // an agent's own run refuses sampled frames
  const strict = clip()
  const own = catalog.agentStart(db, { scope: 'ids', file_ids: [strict] }, { name: 'bot', tokenId: null })
  const lease = catalog.claim(db, own.id, { name: 'bot', tokenId: null }, 'x', 'http://x').lease
  catalog.markDelivered(db, lease)
  assert.throws(() => catalog.submit(db, { lease, model: 'm', evidence: 'e', outcome: 'review', tags: [], watched_full_video: false, dry_run: true,
    coverage: { source: 'sampled', method: 'frames', frame_count: 4, duration_ms: 2000 } }, { name: 'bot', tokenId: null }), /entire original/)
})

test('transcripts and scene cuts for the player, and search finds spoken words', { skip }, async () => {
  const id = clip()
  db.prepare('INSERT OR REPLACE INTO transcripts(file_id,text,segments_json,language,media_rev) VALUES(?,?,?,?,1)')
    .run(id, 'welcome to springboard', JSON.stringify([{ start: 0, end: 1, text: 'welcome to springboard' }]), 'en')
  const t = (await ctx.get(`/api/files/${id}/transcript`)).data
  assert.equal(t.status, 'ok'); assert.equal(t.segments[0].text, 'welcome to springboard')
  assert.deepEqual((await ctx.get('/api/files?search=springboard')).data.files.map((f) => f.id), [id])
  db.prepare('UPDATE files SET media_rev=2 WHERE id=?').run(id)
  assert.equal((await ctx.get('/api/files?search=springboard')).data.files.length, 0, 'a stale transcript is not searched')
  const p = path.join(ctx.mediaDir, 'cuts.mp4')
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=160x90:r=10:d=1', '-f', 'lavfi', '-i', 'color=white:s=160x90:r=10:d=1', '-filter_complex', '[0][1]concat=n=2', '-pix_fmt', 'yuv420p', p])
  const cuts = addFile(ctx, 'cuts.mp4', { filepath: p, duration: 2 })
  assert.deepEqual((await ctx.get(`/api/files/${cuts}/scenes`)).data.cuts, [1000])
  assert.ok(!readdirSync(ctx.mediaDir).some((f) => f.includes('proxy')))
})

test('a worker is signed in from the settings page: link and code pass through, nothing else does', async () => {
  const token = async (name) => ({ Authorization: 'Bearer ' + (await ctx.post('/api/tokens', { name, catalog_only: true })).data.token })
  const mine = await token('w1'), other = await token('w2')
  const beat = (body, headers = mine) => ctx.post('/api/agent/v1/catalog/heartbeat', { owner: 'signer', service: true, runner: 'codex', model: 'm', effort: 'high', signed_in: { codex: false }, ...body }, headers)
  const act = (action, body = {}) => ctx.post('/api/ai/workers/signer/' + action, body)
  const seen = async () => (await ctx.get('/api/ai/config')).data.workers.find((w) => w.name === 'signer')

  assert.equal((await act('sign-in', { ai: 'claude' })).status, 409, 'unknown worker')
  assert.deepEqual((await beat({})).data, { ok: true, runner: null, command: null })
  assert.equal((await beat({}, other)).status, 409, 'another token cannot take over the name')
  assert.equal((await act('sign-in', { ai: 'gemini' })).status, 400)
  assert.equal((await act('sign-in', { ai: 'claude' })).status, 200)
  assert.equal((await seen()).login.state, 'starting')
  assert.equal((await act('code', { code: 'too#early' })).status, 409)
  assert.deepEqual((await beat({ login: null })).data.command, { type: 'sign-in', ai: 'claude' })
  assert.equal((await beat({})).data.command, null, 'delivered once')

  await beat({ login: { ai: 'claude', state: 'waiting', url: 'https://evil.example/claude.ai' } })
  assert.equal((await seen()).login.url, null, 'only the official sign-in pages are shown')
  await beat({ login: { ai: 'claude', state: 'waiting', url: 'https://claude.ai/oauth/authorize?x=1' } })
  assert.equal((await seen()).login.url, 'https://claude.ai/oauth/authorize?x=1')
  assert.equal((await act('code', { code: 'two words' })).status, 400)
  assert.equal((await act('code', { code: ' secret#code ' })).status, 200)
  assert.ok(!JSON.stringify((await ctx.get('/api/ai/config')).data).includes('secret#code'))
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE detail_json LIKE '%secret#code%'").get().n, 0)
  assert.deepEqual((await beat({})).data.command, { type: 'code', code: 'secret#code' })

  assert.equal((await act('use', { ai: 'claude' })).status, 200)
  assert.equal((await beat({ signed_in: { claude: true }, login: { ai: 'claude', state: 'done' } })).data.runner, 'claude')
  const w = await seen()
  assert.equal(w.runner, 'claude'); assert.equal(w.signed_in.claude, true); assert.equal(w.tokenId, undefined); assert.equal(w.command, undefined)
})
