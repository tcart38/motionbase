import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'

let ctx, H, f, tagWipe, tagFast
const A = '/api/agent/v1'
const submit = (id, b, h = H) => ctx.post(`${A}/files/${id}/analysis-proposals`, b, h)
before(async () => {
  ctx = await startTestServer()
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'agent' })).data.token}` }
  const cat = (await ctx.post('/api/categories', { name: 'Technique', selection: 'multi' })).data
  tagWipe = (await ctx.post('/api/tags', { name: 'wipe', category_id: cat.id })).data.id
  tagFast = (await ctx.post('/api/tags', { name: 'fast', category_id: cat.id })).data.id
  f = addFile(ctx, 'reel.mp4', { duration: 30 })
})
after(() => ctx.close())

const mom = (o = {}) => ({ start_ms: 1000, end_ms: 2500, title: 'Wipe to logo', tags: ['Technique/wipe', tagFast], confidence: 0.8, evidence: 'hard wipe at 1.2s', ...o })

test('dry run previews and writes nothing; a real submit creates drafts and leaves the file unreviewed', async () => {
  const before = ctx.db.prepare('SELECT needs_tagging, reviewed_at, reviewed_by FROM files WHERE id = ?').get(f)
  const dry = await submit(f, { idempotency_key: 'k1', dry_run: true, moments: [mom()] })
  assert.equal(dry.status, 200)
  assert.equal(dry.data.would_add.moments, 1)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments').get().n, 0)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM media_analysis_runs').get().n, 0)

  const r = await submit(f, {
    idempotency_key: 'k1', model: 'test-model', input_modes: ['frames'], media_rev: 1, moments: [mom()],
    measurements: [{ name: 'loudness', value: -14.2, unit: 'LUFS', method: 'ebur128' }],
    fields: [{ field: 'description', value: 'A product reel' }],
  })
  assert.equal(r.status, 201, JSON.stringify(r.data))
  assert.deepEqual(r.data.added, { moments: 1, measurements: 1, fields: 1, skipped: 0 })
  assert.deepEqual(ctx.db.prepare('SELECT needs_tagging, reviewed_at, reviewed_by FROM files WHERE id = ?').get(f), before, 'file must not be marked reviewed')
  assert.equal(ctx.db.prepare("SELECT review_state FROM moments").get().review_state, 'draft')
  // drafts are invisible to search and to the agent moment list
  assert.equal((await ctx.get('/api/moments/search?q=wipe')).data.files.length, 0)
  assert.equal((await ctx.get(`${A}/files/${f}/moments`, H)).data.moments.length, 0)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM file_tags').get().n, 0, 'whole-clip tags untouched')
})

test('idempotent: the same key returns the first result and records nothing new', async () => {
  const again = await submit(f, { idempotency_key: 'k1', moments: [mom({ title: 'Something else' })] })
  assert.equal(again.status, 200)
  assert.equal(again.data.replayed, true)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments').get().n, 1)
})

test('same proposal under a new key is reported as already proposed; measurements stay apart', async () => {
  const r = await submit(f, { idempotency_key: 'k2', moments: [mom()], measurements: [{ name: 'loudness', value: -14.2, unit: 'LUFS', method: 'ebur128' }] })
  assert.equal(r.status, 200)
  assert.equal(r.data.applied, false)
  assert.deepEqual(r.data.skipped.map((s) => s.reason).sort(), ['already_proposed', 'already_recorded'])
  const list = (await ctx.get(`/api/files/${f}/proposals`)).data
  assert.equal(list.suggestions.length, 1)
  assert.equal(list.measurements.length, 1)
  assert.equal(list.measurements[0].method, 'ebur128')
  assert.equal(list.fields[0].proposed, 'A product reel')
  assert.equal(list.suggestions[0].tags.length, 2)
  assert.equal(list.pending_count, 2) // one moment + one field
})

test('validation: range, tags, limits, stale media_rev, unknown tags are skipped', async () => {
  assert.equal((await submit(f, { moments: [mom()] })).status, 400, 'idempotency_key required')
  assert.equal((await submit(f, { idempotency_key: 'v1', moments: [mom({ end_ms: 99999999 })] })).status, 400)
  assert.equal((await submit(f, { idempotency_key: 'v2', moments: [mom({ start_ms: 5, end_ms: 5 })] })).status, 400)
  assert.equal((await submit(f, { idempotency_key: 'v3', moments: Array.from({ length: 51 }, (_, i) => mom({ title: `m${i}` })) })).status, 400)
  assert.equal((await submit(f, { idempotency_key: 'v4', media_rev: 7, moments: [mom({ title: 'x' })] })).data.code, 'stale_media_rev')
  assert.equal((await submit(f, { idempotency_key: 'v5', measurements: [{ name: 'x', value: 1 }] })).status, 400, 'method required')
  const tagCount = ctx.db.prepare('SELECT COUNT(*) n FROM tags').get().n
  const r = await submit(f, { idempotency_key: 'v6', moments: [mom({ title: 'Ghost tag', tags: ['Technique/nope', tagWipe] })] })
  assert.equal(r.status, 201)
  assert.ok(r.data.skipped.some((s) => s.reason === 'unknown_tag'))
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM tags').get().n, tagCount, 'tags are never created')
})

test('accept with edited bounds makes the moment real and searchable; the file stays unreviewed', async () => {
  const list = (await ctx.get(`/api/files/${f}/proposals`)).data
  const s = list.suggestions.find((x) => x.moment.title === 'Wipe to logo')
  const rev = s.moment.revision
  const ids = [s.proposal_id, ...s.tags.map((t) => t.proposal_id)]
  const bad = await ctx.post(`/api/files/${f}/proposals/decide`, { accept: ids, edits: { [s.proposal_id]: { start_ms: 4000, end_ms: 3000 } } })
  assert.equal(bad.status, 400)
  const stale = await ctx.post(`/api/files/${f}/proposals/decide`, { accept: ids, edits: { [s.proposal_id]: { revision: rev + 5 } } })
  assert.equal(stale.status, 409)
  const ok = await ctx.post(`/api/files/${f}/proposals/decide`, { accept: ids, edits: { [s.proposal_id]: { start_ms: 1100, end_ms: 2400, revision: rev } } })
  assert.equal(ok.status, 200, JSON.stringify(ok.data))
  assert.equal(ok.data.accepted, 3)
  const m = ctx.db.prepare("SELECT * FROM moments WHERE title = 'Wipe to logo'").get()
  assert.equal(m.review_state, 'accepted'); assert.equal(m.start_ms, 1100)
  assert.equal((await ctx.get('/api/moments/search?q=wipe')).data.files.length, 1)
  assert.equal(ctx.db.prepare('SELECT reviewed_at FROM files WHERE id = ?').get(f).reviewed_at, null)
  // resubmitting the accepted proposal is reported, not duplicated
  const again = await submit(f, { idempotency_key: 'k9', moments: [mom()] })
  assert.ok(['already_accepted', 'already_exists'].includes(again.data.skipped[0].reason))
})

test('reject hides it, an identical retry is skipped, reopen allows it again, accept of a field writes the file', async () => {
  await submit(f, { idempotency_key: 'r1', moments: [mom({ start_ms: 8000, end_ms: 9000, title: 'Bad cue', tags: [tagWipe] })] })
  const s = (await ctx.get(`/api/files/${f}/proposals`)).data.suggestions.find((x) => x.moment.title === 'Bad cue')
  const rej = await ctx.post(`/api/files/${f}/proposals/decide`, { reject: [s.proposal_id] })
  assert.equal(rej.data.rejected, 1)
  assert.equal(ctx.db.prepare("SELECT review_state FROM moments WHERE title = 'Bad cue'").get().review_state, 'rejected')
  const retry = await submit(f, { idempotency_key: 'r2', moments: [mom({ start_ms: 8000, end_ms: 9000, title: ' bad CUE ', tags: [tagWipe] })] })
  assert.equal(retry.data.skipped[0].reason, 'previously_rejected')
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM moments WHERE title LIKE '%ad%ue'").get().n, 1)
  const re = await ctx.post(`/api/files/${f}/proposals/decide`, { reopen: [s.proposal_id] })
  assert.equal(re.data.reopened, 1)
  assert.equal(ctx.db.prepare("SELECT review_state FROM moments WHERE title = 'Bad cue'").get().review_state, 'draft')

  const fld = (await ctx.get(`/api/files/${f}/proposals`)).data.fields[0]
  const acc = await ctx.post(`/api/files/${f}/proposals/decide`, { accept: [fld.proposal_id] })
  assert.equal(ctx.db.prepare('SELECT description FROM files WHERE id = ?').get(f).description, 'A product reel')
  // and the whole decision can be undone
  const rev = await ctx.post(`/api/activity/${acc.data.activity_id}/revert`)
  assert.equal(rev.status, 200, JSON.stringify(rev.data))
  assert.equal(ctx.db.prepare('SELECT description FROM files WHERE id = ?').get(f).description, null)
  assert.equal((await ctx.get(`/api/files/${f}/proposals`)).data.fields[0].decision, 'pending')
})

test('the Inbox badge list, the flag, and undoing a whole submission', async () => {
  const pend = (await ctx.get('/api/proposals/pending')).data.files
  assert.equal(pend[0].file_id, f)
  const g = addFile(ctx, 'other.mp4', { duration: 20 })
  const r = await submit(g, { idempotency_key: 'u1', moments: [mom({ tags: [] })] })
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments WHERE file_id = ?').get(g).n, 1)
  const undo = await ctx.post(`${A}/activity/${r.data.activity_id}/undo`, {}, H)
  assert.equal(undo.status, 200, JSON.stringify(undo.data))
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments WHERE file_id = ?').get(g).n, 0)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM media_analysis_runs WHERE file_id = ?').get(g).n, 0)

  await ctx.api('PUT', '/api/settings', { moments_enabled: false })
  assert.equal((await submit(f, { idempotency_key: 'off', moments: [mom()] })).data.code, 'moments_disabled')
  assert.equal((await ctx.get(`/api/files/${f}/proposals`)).status, 404)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM moments').get().n >= 1, true, 'nothing is deleted when the flag is off')
})
