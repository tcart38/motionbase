import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import path from 'path'
import { startTestServer, addFile } from './helpers.js'

let ctx
before(async () => { ctx = await startTestServer() })
after(() => ctx.close())

test('migration runner sets user_version and seeds', () => {
  const cats = ctx.db.prepare('SELECT name FROM tag_categories ORDER BY name').all().map((r) => r.name)
  assert.deepEqual(cats, ['Aspect Ratio', 'Brand', 'Video Type'])
})

test('list, get, tag diff and favorites', async () => {
  const id = addFile(ctx, 'a.mp4')
  const brand = (await ctx.get('/api/categories')).data.find((c) => c.name === 'Brand')
  const t1 = (await ctx.post('/api/tags', { category_id: brand.id, name: 'Acme' })).data
  const t2 = (await ctx.post('/api/tags', { category_id: brand.id, name: 'Globex' })).data

  let r = await ctx.patch(`/api/files/${id}`, { tag_ids: [t1.id], is_favorite: true })
  assert.equal(r.status, 200)
  assert.deepEqual(r.data.tags.map((t) => t.name), ['Acme'])
  assert.equal(r.data.is_favorite, 1)

  r = await ctx.patch(`/api/files/${id}`, { tag_ids: [t2.id] })
  assert.deepEqual(r.data.tags.map((t) => t.name), ['Globex'])

  r = await ctx.get(`/api/files?tags=${t2.id}`)
  assert.equal(r.data.total, 1)
  assert.equal(r.data.files[0].tags[0].name, 'Globex')

  r = await ctx.get('/api/files/99999')
  assert.equal(r.status, 404)
})

test('inbox view, counts, status and agent-source filters', async () => {
  const a = addFile(ctx, 'inbox-a.mp4')
  const b = addFile(ctx, 'inbox-b.mp4')
  const before = (await ctx.get('/api/files/counts')).data
  assert.equal(before.inbox, before.total - (await ctx.get('/api/files?status=reviewed&limit=1')).data.total)

  await ctx.post('/api/files/bulk', { file_ids: [a], mark_reviewed: true })
  const after = (await ctx.get('/api/files/counts')).data
  assert.equal(after.inbox, before.inbox - 1)

  const inbox = (await ctx.get('/api/files?view=inbox&limit=500')).data
  assert.ok(inbox.files.some((f) => f.id === b))
  assert.ok(!inbox.files.some((f) => f.id === a))
  assert.equal((await ctx.get('/api/files?status=pending&limit=1')).status, 200)

  const brand = (await ctx.get('/api/categories')).data.find((c) => c.name === 'Brand')
  const t = (await ctx.post('/api/tags', { category_id: brand.id, name: 'AgentTagged' })).data
  ctx.db.prepare("INSERT INTO file_tags (file_id, tag_id, source) VALUES (?, ?, 'agent')").run(b, t.id)
  const ai = (await ctx.get('/api/files?source=agent')).data
  assert.deepEqual(ai.files.map((f) => f.id), [b])
  const next = (await ctx.get(`/api/files/${b}/next?source=agent`)).data
  assert.equal(next.nextId, b)
})

test('duration range filter on the file list, next-file and bounds', async () => {
  const a = addFile(ctx, 'dur-a.mp4', { duration: 20 })
  const b = addFile(ctx, 'dur-b.mp4', { duration: 90 })
  const c = addFile(ctx, 'dur-c.mp4', { duration: 400 })
  const ids = async (q) => (await ctx.get(`/api/files?search=dur-&${q}`)).data.files.map((f) => f.id).sort((x, y) => x - y)
  assert.deepEqual(await ids('duration_min=60&duration_max=120'), [b])
  assert.deepEqual(await ids('duration_max=60'), [a])
  assert.deepEqual(await ids('duration_min=60'), [b, c])
  assert.deepEqual(await ids('duration_min=abc'), [a, b, c]) // junk bound ignored
  const r = await ctx.get(`/api/files/${b}/next?search=dur-&duration_min=60`)
  assert.equal(r.data.nextId, c)
  const range = (await ctx.get('/api/files/duration-range')).data
  assert.ok(range.min <= 20 && range.max >= 400)
})

test('web rename rejects unsafe names, collisions and invalid edits before moving', async () => {
  const id = addFile(ctx, 'original.mp4')
  const url = `/api/files/${id}`
  const original = path.join(ctx.mediaDir, 'original.mp4')
  for (const filename of ['../escape.mp4', 'a/b', 'a\\b', '..', 'a..b', '.hidden', 'a\0b', ' ', null, 'a'.repeat(201)]) {
    assert.equal((await ctx.patch(url, { filename })).status, 400, String(filename))
  }
  writeFileSync(path.join(ctx.mediaDir, 'disk.mp4'), 'keep')
  addFile(ctx, 'record.mp4', { filepath: path.join(ctx.mediaDir, 'record.mp4'), is_missing: 1 })
  for (const filename of ['disk.mp4', 'record.mp4']) {
    assert.equal((await ctx.patch(url, { filename, notes: 'blocked' })).status, 409)
  }
  assert.equal(readFileSync(path.join(ctx.mediaDir, 'disk.mp4'), 'utf8'), 'keep')
  for (const changes of [{ folder_id: 99999 }, { tag_ids: [99999] }]) {
    assert.equal((await ctx.patch(url, { filename: 'new.mp4', ...changes })).status, 404)
  }
  for (const changes of [{ notes: {} }, { tag_ids: 1 }, { tag_ids: [true] }, { folder_id: [] }, { is_favorite: 'no' }]) {
    assert.equal((await ctx.patch(url, { filename: 'new.mp4', ...changes })).status, 400)
  }
  assert.equal(readFileSync(original, 'utf8'), 'x')
  assert.equal(existsSync(path.join(ctx.mediaDir, 'new.mp4')), false)
  assert.equal((await ctx.get(url)).data.notes, null)
  const r = await ctx.patch(url, { filename: 'new', notes: 'edited' })
  assert.equal(r.status, 200)
  assert.equal(r.data.filename, 'new.mp4')
  assert.equal(r.data.notes, 'edited')
  assert.equal(readFileSync(path.join(ctx.mediaDir, 'new.mp4'), 'utf8'), 'x')
  assert.equal(existsSync(original), false)
})

test('web rename restores disk, metadata and history on database failure', async () => {
  const id = addFile(ctx, 'before.mp4')
  const url = `/api/files/${id}`
  ctx.db.exec(`CREATE TEMP TRIGGER fail_rename BEFORE INSERT ON file_events WHEN NEW.action = 'renamed'
    BEGIN SELECT RAISE(ABORT, 'simulated history failure'); END`)
  try {
    assert.equal((await ctx.patch(url, { filename: 'after.mp4', notes: 'edit' })).status, 500)
  } finally {
    ctx.db.exec('DROP TRIGGER fail_rename')
  }
  assert.equal(readFileSync(path.join(ctx.mediaDir, 'before.mp4'), 'utf8'), 'x')
  assert.equal(existsSync(path.join(ctx.mediaDir, 'after.mp4')), false)
  const { data } = await ctx.get(url)
  assert.equal(data.filename, 'before.mp4')
  assert.equal(data.notes, null)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM file_events WHERE file_id = ?').get(id).n, 0)
})

test('file search treats LIKE wildcards and escape characters literally', async () => {
  const id = addFile(ctx, '100%_done.mp4', { notes: 'a!b\\c' })
  addFile(ctx, '10001done.mp4', { notes: 'abc' })
  for (const query of ['100%', '_', '!', '\\']) {
    const result = await ctx.get('/api/files?search=' + encodeURIComponent(query))
    assert.deepEqual(result.data.files.map((f) => f.id), [id])
  }
})
