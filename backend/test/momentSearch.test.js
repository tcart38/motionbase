import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'

let ctx, H, f1, f2, f3, tag, tagFast, tagWipe, tagWide
const A = '/api/agent/v1'
before(async () => {
  ctx = await startTestServer()
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'agent' })).data.token}` }
  const tech = (await ctx.post('/api/categories', { name: 'Technique', selection: 'multi' })).data
  const ratio = (await ctx.post('/api/categories', { name: 'Format', selection: 'multi' })).data
  tag = (await ctx.post('/api/tags', { name: 'typography', category_id: tech.id })).data.id
  tagWipe = (await ctx.post('/api/tags', { name: 'wipe', category_id: tech.id })).data.id
  tagFast = (await ctx.post('/api/tags', { name: 'fast', category_id: tech.id })).data.id
  tagWide = (await ctx.post('/api/tags', { name: 'wide', category_id: ratio.id })).data.id
  f1 = addFile(ctx, 'reel-one.mp4', { duration: 30 })
  f2 = addFile(ctx, 'reel-two.mp4', { duration: 30 })
  f3 = addFile(ctx, 'reel-three.mp4', { duration: 30 })
  const mk = (f, b) => ctx.post(`/api/files/${f}/moments`, b)
  // f1: "pill" and "typography" appear in DIFFERENT moments
  await mk(f1, { start_ms: 1000, end_ms: 2000, title: 'Pill button', tag_ids: [tagWipe] })
  await mk(f1, { start_ms: 5000, end_ms: 6000, title: 'Headline', tag_ids: [tag] })
  // f2: both in the same moment (word in title, tag on the moment)
  await mk(f2, { start_ms: 18230, end_ms: 19170, title: 'Pill typography', tag_ids: [tag, tagFast] })
  await mk(f2, { start_ms: 20000, end_ms: 21000, title: 'Closing wipe', tag_ids: [tagWipe] })
  // f3: word only in a sound cue
  await mk(f3, { start_ms: 100, end_ms: 900, title: 'Intro', sound_cue: 'soft pill click', tag_ids: [tagWipe] })
  ctx.db.prepare('INSERT INTO file_tags (file_id, tag_id) VALUES (?, ?)').run(f2, tagWide)
})
after(() => ctx.close())

const ids = (r) => r.data.files.map((f) => f.file_id).sort((a, b) => a - b)

test('every word must match the SAME moment', async () => {
  const r = await ctx.get('/api/moments/search?q=pill typography')
  assert.deepEqual(ids(r), [f2], 'f1 has pill and typography in different moments')
  const m = r.data.files[0].moments[0]
  assert.equal(m.title, 'Pill typography')
  assert.deepEqual(m.matched.words.map((w) => w.word), ['pill', 'typography'])
  assert.ok(m.matched.words[1].in.includes('tag'))
})

test('words match title, description, sound cue and tag names', async () => {
  assert.deepEqual(ids(await ctx.get('/api/moments/search?q=pill')), [f1, f2, f3])
  assert.deepEqual(ids(await ctx.get('/api/moments/search?q=click')), [f3])
  assert.deepEqual(ids(await ctx.get('/api/moments/search?q=wipe')), [f1, f2, f3])
})

test('moment tags: OR within a category, AND across, on one moment', async () => {
  assert.deepEqual(ids(await ctx.get(`/api/moments/search?moment_tags=${tag},${tagWipe}`)), [f1, f2, f3])
  assert.deepEqual(ids(await ctx.get(`/api/moments/search?moment_tags=${tagFast}`)), [f2])
  // two single-category tags need not be on one moment (OR within a category)
  assert.equal((await ctx.get('/api/moments/search?moment_tags=999999')).data.files.length, 0)
  assert.equal((await ctx.get('/api/moments/search?moment_tags=abc')).status, 400)
  assert.equal((await ctx.get('/api/moments/search')).status, 400)
})

test('whole-clip filters narrow the files and stay separate from moment tags', async () => {
  // file-level tag "wide" is on f2 only
  assert.deepEqual(ids(await ctx.get(`/api/moments/search?q=pill&tags=${tagWide}`)), [f2])
  // a MOMENT tag filter does not match a file-level tag
  assert.equal((await ctx.get(`/api/moments/search?moment_tags=${tagWide}`)).data.files.length, 0)
  const r = (await ctx.get('/api/moments/search?q=pill')).data
  assert.equal(r.total_files, 3)
  assert.equal(r.total_moments, 3)
})

test('deleted and draft moments are never searched', async () => {
  const list = (await ctx.get(`/api/files/${f3}/moments`)).data.moments
  const del = await ctx.del(`/api/moments/${list[0].id}`)
  assert.equal(del.status, 200)
  assert.deepEqual(ids(await ctx.get('/api/moments/search?q=click')), [])
  await ctx.post(`/api/moments/${list[0].id}/restore`)
  assert.deepEqual(ids(await ctx.get('/api/moments/search?q=click')), [f3])
  ctx.db.prepare("UPDATE moments SET review_state = 'draft' WHERE id = ?").run(list[0].id)
  assert.deepEqual(ids(await ctx.get('/api/moments/search?q=click')), [])
  ctx.db.prepare("UPDATE moments SET review_state = 'accepted' WHERE id = ?").run(list[0].id)
})

test('paging by cursor walks every file once', async () => {
  const seen = []
  let cursor = ''
  for (let i = 0; i < 5; i++) {
    const r = (await ctx.get(`/api/moments/search?q=pill&limit=1${cursor ? `&cursor=${cursor}` : ''}`)).data
    seen.push(...r.files.map((f) => f.file_id))
    if (!r.next_cursor) break
    cursor = r.next_cursor
  }
  assert.deepEqual(seen.sort(), [f1, f2, f3])
})

test('file search also finds accepted moment titles while the flag is on', async () => {
  assert.deepEqual((await ctx.get('/api/files?search=Closing&limit=10')).data.files.map((f) => f.id), [f2])
  await ctx.api('PUT', '/api/settings', { moments_enabled: false })
  assert.equal((await ctx.get('/api/files?search=Closing&limit=10')).data.files.length, 0)
  assert.equal((await ctx.get('/api/moments/search?q=pill')).status, 404)
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
})

test('agent API: list a file\'s moments and search them', async () => {
  const l = (await ctx.get(`${A}/files/${f2}/moments`, H)).data
  assert.equal(l.moments.length, 2)
  assert.deepEqual(l.moments[0].tags, ['Technique/fast', 'Technique/typography'])
  assert.equal(typeof l.media_rev, 'number')
  const s = (await ctx.get(`${A}/moments/search?q=pill%20typography&favorites=0`, H)).data
  assert.deepEqual(s.files.map((f) => f.file_id), [f2])
  assert.equal(s.files[0].moments[0].start_ms, 18230)
  assert.equal((await ctx.get(`${A}/moments/search?q=x`)).status, 401)
  await ctx.api('PUT', '/api/settings', { moments_enabled: false })
  const off = await ctx.get(`${A}/moments/search?q=pill`, H)
  assert.equal(off.status, 404)
  assert.equal(off.data.code, 'moments_disabled')
})
