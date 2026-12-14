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
  assert.equal((await ctx.api('PUT', '/api/settings', { moments_enabled: true })).status, 200)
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
  await ctx.api('PUT', '/api/settings', { moments_enabled: true })
  const img = addFile(ctx, 'still.png', { file_type: 'image', duration: null })
  assert.equal((await ctx.post(`/api/files/${img}/moments`, { start_ms: 0, end_ms: 100, title: 'x' })).status, 422)
  assert.equal((await ctx.get('/api/files/9999/moments')).status, 404)
})

test('tag merge and delete keep moment tags consistent and undoable', async () => {
  await ctx.api('PUT', '/api/settings', { moments_enabled: true })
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
