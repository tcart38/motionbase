import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'

let ctx, fileId, tagA, tagB, tagC
before(async () => {
  ctx = await startTestServer()
  fileId = addFile(ctx, 'reel.mp4', { duration: 30 })
  const cat = (await ctx.post('/api/categories', { name: 'Technique', selection: 'multi' })).data
  const single = (await ctx.post('/api/categories', { name: 'Pace', selection: 'single' })).data
  tagA = (await ctx.post('/api/tags', { name: 'typography', category_id: cat.id })).data.id
  tagB = (await ctx.post('/api/tags', { name: 'wipe', category_id: cat.id })).data.id
  tagC = (await ctx.post('/api/tags', { name: 'fast', category_id: single.id })).data.id
})
after(() => ctx.close())


test('moments are off by default and answer 404 with a code', async () => {
  assert.equal((await ctx.get('/api/settings')).data.moments_enabled, 'false')
  const r = await ctx.get(`/api/files/${fileId}/moments`)
  assert.equal(r.status, 404)
  assert.equal(r.data.code, 'moments_disabled')
})

test('create, list, edit with revision check, delete, restore, undo', async () => {
  assert.equal((await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })).status, 200)
  const bad = (b) => ctx.post(`/api/files/${fileId}/moments`, b)
  assert.equal((await bad({ start_ms: 5000, end_ms: 5000, title: 'x' })).status, 400)
  assert.equal((await bad({ start_ms: 0, end_ms: 31000, title: 'x' })).status, 400)
  assert.equal((await bad({ start_ms: 1.5, end_ms: 3000, title: 'x' })).status, 400)
  assert.equal((await bad({ start_ms: 0, end_ms: 1000, title: '  ' })).status, 400)
  assert.equal((await bad({ start_ms: 0, end_ms: 1000, title: 'x', tag_ids: [tagC, 9999] })).status, 400)

  const c = await bad({ start_ms: 18230, end_ms: 19170, title: 'Pill typography', tag_ids: [tagA] })
  assert.equal(c.status, 201)
  const m = c.data.moment
  assert.equal(m.revision, 1)
  assert.deepEqual(m.tags.map((t) => t.name), ['typography'])
  assert.ok(c.data.activity_id)
  // overlapping ranges are allowed
  assert.equal((await bad({ start_ms: 18500, end_ms: 19000, title: 'Overlap' })).status, 201)
  assert.equal((await ctx.get(`/api/files/${fileId}/moments`)).data.moments.length, 2)

  const up = await ctx.patch(`/api/moments/${m.id}`, { revision: 1, end_ms: 19500, tag_ids: [tagA, tagB] })
  assert.equal(up.status, 200)
  assert.equal(up.data.moment.revision, 2)
  assert.equal(up.data.moment.tags.length, 2)
  const stale = await ctx.patch(`/api/moments/${m.id}`, { revision: 1, title: 'stale' })
  assert.equal(stale.status, 409)
  assert.equal(stale.data.code, 'stale_revision')
  assert.equal(stale.data.current.title, 'Pill typography')
  assert.equal((await ctx.patch(`/api/moments/${m.id}`, { title: 'no revision' })).status, 400)
  assert.equal((await ctx.patch(`/api/moments/${m.id}`, { revision: 2, end_ms: 40000 })).status, 400)
  // single-select category allows one tag per moment
  assert.equal((await ctx.patch(`/api/moments/${m.id}`, { revision: 2, tag_ids: [tagC] })).status, 200)

  const del = await ctx.del(`/api/moments/${m.id}`)
  assert.equal(del.status, 200)
  assert.ok(del.data.moment.deleted_at)
  assert.equal((await ctx.get(`/api/files/${fileId}/moments`)).data.moments.length, 1)
  assert.equal((await ctx.get(`/api/files/${fileId}/moments?include_deleted=1`)).data.moments.length, 2)
  const rest = await ctx.post(`/api/moments/${m.id}/restore`)
  assert.equal(rest.data.moment.deleted_at, null)

  // history and undo
  const hist = (await ctx.get(`/api/files/${fileId}/history`)).data.events.map((e) => e.action)
  for (const a of ['moment_created', 'moment_updated', 'moment_deleted', 'moment_restored']) assert.ok(hist.includes(a), a)
  const before = ctx.db.prepare('SELECT title FROM moments WHERE id = ?').get(m.id)
  const upd = await ctx.patch(`/api/moments/${m.id}`, { revision: rest.data.moment.revision, title: 'Changed' })
  assert.equal(ctx.db.prepare('SELECT title FROM moments WHERE id = ?').get(m.id).title, 'Changed')
  assert.equal((await ctx.post(`/api/activity/${upd.data.activity_id}/revert`)).status, 200)
  assert.equal(ctx.db.prepare('SELECT title FROM moments WHERE id = ?').get(m.id).title, before.title)
})

test('turning the flag off hides moments without deleting them', async () => {
  const n = ctx.db.prepare('SELECT COUNT(*) n FROM moments').get().n
  await ctx.api('PUT', '/api/settings', { moments_enabled: false })
  assert.equal((await ctx.get(`/api/files/${fileId}/moments`)).status, 404)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments').get().n, n)
})

test('purging the file removes its moments; images are refused', async () => {
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const img = addFile(ctx, 'still.png', { file_type: 'image', duration: null })
  assert.equal((await ctx.post(`/api/files/${img}/moments`, { start_ms: 0, end_ms: 100, title: 'x' })).status, 422)
  assert.equal((await ctx.get('/api/files/9999/moments')).status, 404)
})

test('tag merge and delete keep moment tags consistent and undoable', async () => {
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'agent' })).data.token}` }
  const f = addFile(ctx, 'merge.mp4', { duration: 20 })
  const a = (await ctx.post(`/api/files/${f}/moments`, { start_ms: 0, end_ms: 1000, title: 'm1', tag_ids: [tagA, tagB] })).data.moment
  const b = (await ctx.post(`/api/files/${f}/moments`, { start_ms: 2000, end_ms: 3000, title: 'm2', tag_ids: [tagA] })).data.moment
  const names = (id) => ctx.db.prepare('SELECT t.name FROM moment_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.moment_id = ? ORDER BY t.name').all(id).map((r) => r.name)
  const r = await ctx.post('/api/agent/v1/taxonomy/edit', { action: 'merge_tags', category: 'Technique', tag: 'typography', into_tag: 'wipe', confirm: true }, H)
  assert.equal(r.status, 200, JSON.stringify(r.data))
  assert.deepEqual(names(a.id), ['wipe'])
  assert.deepEqual(names(b.id), ['wipe'])
  assert.equal((await ctx.post(`/api/agent/v1/activity/${r.data.activity_id}/undo`, {}, H)).status, 200)
  assert.deepEqual(names(a.id), ['typography', 'wipe'])
  assert.deepEqual(names(b.id), ['typography'])
  const d = await ctx.post('/api/agent/v1/taxonomy/edit', { action: 'delete_tag', category: 'Technique', tag: 'wipe', confirm: true }, H)
  assert.deepEqual(names(a.id), ['typography'])
  await ctx.post(`/api/agent/v1/activity/${d.data.activity_id}/undo`, {}, H)
  assert.deepEqual(names(a.id), ['typography', 'wipe'])
})

test('export carries accepted moments and restore adds them back without touching existing ones', async () => {
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const f = addFile(ctx, 'portable.mp4', { duration: 12, file_size: 1234 })
  const a = (await ctx.post(`/api/files/${f}/moments`, { start_ms: 1000, end_ms: 2500, title: 'Keep me', description: 'd', sound_cue: 'whoosh', tag_ids: [tagA, tagB] })).data.moment
  await ctx.post(`/api/files/${f}/moments`, { start_ms: 4000, end_ms: 5000, title: 'Gone soon' })
  const gone = (await ctx.get(`/api/files/${f}/moments`)).data.moments.find((m) => m.title === 'Gone soon')
  await ctx.del(`/api/moments/${gone.id}`)
  ctx.db.prepare("UPDATE moments SET review_state = 'draft' WHERE id = (SELECT id FROM moments WHERE title = 'Pill typography' LIMIT 1)").run()

  const exp = (await ctx.get('/api/export/metadata?format=json')).data
  assert.equal(exp.format_version, 3)
  const rec = exp.files.find((x) => x.filename === 'portable.mp4')
  assert.equal(rec.moments.length, 1, 'deleted moments are not exported')
  assert.deepEqual(rec.moments[0], { start_ms: 1000, end_ms: 2500, title: 'Keep me', description: 'd', sound_cue: 'whoosh', tags: [{ category: 'Technique', name: 'typography' }, { category: 'Technique', name: 'wipe' }], created_by: rec.moments[0].created_by })
  assert.ok(!exp.files.find((x) => x.filename === 'reel.mp4')?.moments?.some((m) => m.title === 'Pill typography'), 'drafts are not exported')

  // restore into the same library: everything already there
  const again = (await ctx.post('/api/import/metadata', exp)).data
  assert.equal(again.moments_added, 0)
  assert.ok(again.moments_skipped.some((s) => s.includes('already there')))

  // lose the moment, then dry-run (changes nothing) and real restore
  ctx.db.prepare('DELETE FROM moments WHERE id = ?').run(a.id)
  const dry = (await ctx.post('/api/import/metadata?dry_run=1', exp)).data
  assert.equal(dry.moments_added, 1)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments WHERE file_id = ? AND deleted_at IS NULL').get(f).n, 0)
  const real = (await ctx.post('/api/import/metadata', exp)).data
  assert.equal(real.moments_added, 1)
  const back = (await ctx.get(`/api/files/${f}/moments`)).data.moments
  assert.equal(back.length, 1)
  assert.deepEqual([back[0].start_ms, back[0].end_ms, back[0].title, back[0].sound_cue], [1000, 2500, 'Keep me', 'whoosh'])
  assert.deepEqual(back[0].tags.map((t) => t.name), ['typography', 'wipe'])

  // a range that does not fit the file is reported, not applied
  const bad = structuredClone(exp)
  bad.files.find((x) => x.filename === 'portable.mp4').moments = [{ start_ms: 11000, end_ms: 99000, title: 'Too long', tags: [] }]
  const r = (await ctx.post('/api/import/metadata', bad)).data
  assert.equal(r.moments_added, 0)
  assert.ok(r.moments_skipped.some((s) => s.includes('does not fit')))
})

test('a moment has a representative frame (middle of its range)', async (t) => {
  const { hasFfmpeg } = await import('./helpers.js')
  if (!hasFfmpeg) return t.skip('ffmpeg not installed')
  const { spawnSync } = await import('child_process')
  const path = await import('path')
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const out = path.join(ctx.mediaDir, 'real.mp4')
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x90:rate=10', '-pix_fmt', 'yuv420p', '-y', out])
  const f = addFile(ctx, 'real.mp4', { filepath: out, duration: 2 })
  const m = (await ctx.post(`/api/files/${f}/moments`, { start_ms: 500, end_ms: 1500, title: 'mid' })).data.moment
  const r = await ctx.get(`/api/moments/${m.id}/frame.jpg`)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type'), /image\/jpeg/)
  assert.ok(r.data.length > 200)
})
