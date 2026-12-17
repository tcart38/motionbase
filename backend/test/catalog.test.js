import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'
import { startRun, summary, claim, submit, control, resolveReview } from '../src/services/catalog/catalog.js'
import { revertActivity } from '../src/services/activity.js'

// A loopback client can read the final byte before Node emits the server's finish event.
async function download(db, item) {
  const response = await fetch(item.url)
  assert.equal(response.status, 200)
  assert.equal((await response.arrayBuffer()).byteLength, item.bytes)
  for (let i = 0; i < 100; i++) {
    if (db.prepare('SELECT delivered FROM catalog_items WHERE lease=?').get(item.lease)?.delivered) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('No completed transfer recorded')
}

test('catalog runs survive pause, expiry and failure without losing manual changes', async (t) => {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const { db } = ctx
  const agent = { name: 'catalog', tokenId: null }
  const actor = { label: 'user' }
  const id = addFile(ctx, 'test.mp4')
  addFile(ctx, 'image.jpg', { file_type: 'image' })
  addFile(ctx, 'gone.mp4', { is_missing: 1 })
  const cat = db
    .prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Pilot brand','expand')")
    .run().lastInsertRowid
  const tag = { category_id: cat, name: 'ACME', confidence: 0.95 }
  const run = startRun(db, { scope: 'untagged', name: 'Pilot' })
  assert.equal(run.total, 1)
  const take = () => claim(db, run.id, agent, 'worker', ctx.baseUrl)
  const first = take()
  control(db, run.id, 'pause', actor)
  assert.throws(take, /paused/)
  control(db, run.id, 'resume', actor)
  assert.equal((await fetch(first.url)).status, 410)
  const stale = take()
  db.prepare('UPDATE catalog_items SET expires=0').run()
  assert.equal(summary(db, run.id).counts.pending, 1)
  const next = take()
  const decide = (video, extra = {}) =>
    submit(
      db,
      { lease: video.lease, outcome: 'failed', model: 'test', evidence: 'unavailable', dry_run: false, ...extra },
      agent,
    )
  assert.throws(() => decide(stale), /expired/)
  decide(next)
  assert.equal(summary(db, run.id).counts.failed, 1)
  control(db, run.id, 'retry', actor)
  const retry = take()
  await download(db, retry)
  const complete = { watched_full_video: true, outcome: 'done', tags: [tag, { ...tag, name: 'acme' }] }
  assert.equal(decide(retry, { ...complete, dry_run: true }).added.length, 1)
  assert.equal(summary(db, run.id).created, 0)
  decide(retry, complete)
  assert.equal(summary(db, run.id).applied, 1)
  const tagId = db.prepare('SELECT id FROM tags WHERE category_id=?').get(cat).id
  db.prepare('DELETE FROM file_tags WHERE file_id=?').run(id)
  db.prepare("INSERT INTO file_tags(file_id,tag_id,source) VALUES(?,?,'user')").run(id, tagId)
  control(db, run.id, 'undo', actor)
  assert.equal(db.prepare('SELECT source FROM file_tags WHERE file_id=?').get(id).source, 'user')
})

test('confirmation, locked categories, changed media and stale snapshot undo', async (t) => {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const { db } = ctx
  const id = addFile(ctx, 'movie.mp4')
  const cat = db
    .prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Format','locked')")
    .run().lastInsertRowid
  db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Ad')").run(cat)
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('agent_requires_confirmation','true')").run()
  const run = startRun(db, { name: 'Catalog' })
  const agent = { name: 'test', tokenId: null }
  const video = claim(db, run.id, agent, 'owner', ctx.baseUrl)
  await download(db, video)
  const apply = (name) =>
    submit(
      db,
      {
        lease: video.lease,
        model: 'test',
        evidence: 'test',
        outcome: 'done',
        tags: [{ category_id: cat, name }],
        watched_full_video: true,
        dry_run: false,
      },
      agent,
    )
  assert.throws(() => apply('New'), /existing tags/)
  assert.equal(apply('Ad').state, 'review')
  assert.equal(summary(db, run.id).applied, 0)
  resolveReview(db, run.id, id, true, { label: 'me' })
  assert.equal(summary(db, run.id).applied, 1)
  const second = startRun(db, { name: 'Repeat', exclude_completed: false })
  const old = claim(db, second.id, agent, 'owner', ctx.baseUrl)
  db.prepare('UPDATE files SET media_rev=2').run()
  assert.equal((await fetch(old.url)).status, 410)
  const { runBatch } = await import('../src/services/agentUpdates.js')
  const { body } = runBatch(db, { updates: [{ file_id: id, notes: 'test' }] }, { agent, action: 'files.bulk' })
  db.prepare("UPDATE files SET notes='later'").run()
  assert.throws(() => revertActivity(db, body.activity_id), /changed after/)
})

test('confidence, near names, approved aliases, separate search, forecasts and safe undo', async (t) => {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const { db } = ctx
  const id = addFile(ctx, 'first.mp4', { description: 'source caption' })
  addFile(ctx, 'second.mp4')
  const category_id = db
    .prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Animation style','expand')")
    .run().lastInsertRowid
  db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Kinetic')").run(category_id)
  const agent = { name: 'test', tokenId: null }
  const actor = { label: 'test' }
  const run = startRun(db, { name: 'Test', unit_cost: 0.6 })
  assert.equal(run.estimate.cost, 1.2)
  const stale = claim(db, run.id, agent, 'worker', ctx.baseUrl)
  const first = claim(db, run.id, agent, 'worker', ctx.baseUrl, true)
  assert.equal(first.file_id, id)
  assert.equal((await fetch(stale.url)).status, 410)
  await download(db, first)
  db.prepare('UPDATE catalog_items SET started=? WHERE file_id=?').run(Date.now() - 12000, id)
  const tags = ['Kinetics', 'Minimal', 'Rotoscope'].map((name, i) => ({
    category_id,
    name,
    confidence: i === 1 ? 0.54 : 0.96,
  }))
  const submitVideo = (item, list) =>
    submit(
      db,
      {
        lease: item.lease,
        model: 'mock',
        evidence: 'mock',
        tags: list,
        ai_description: 'Sparkling carousel',
        outcome: 'done',
        dry_run: false,
        watched_full_video: true,
        tokens: 320,
        cost_usd: 0.24,
      },
      agent,
    )
  const result = submitVideo(first, tags)
  assert.equal(result.state, 'review')
  assert.equal(result.suggestions[0].near, 'Kinetic')
  assert.equal(result.suggestions[1].confidence, 0.54)
  assert.equal(result.added.length, 1)
  const estimate = summary(db, run.id).estimate
  assert.equal(estimate.cost, 0.24)
  assert.equal(estimate.tokens, 320)
  assert(estimate.seconds >= 12)
  const search = async () => (await ctx.get('/api/files?search=carousel')).data.total
  assert.equal(await search(), 0)
  resolveReview(db, run.id, id, true, actor, ['merge', 'skip'])
  assert.equal(await search(), 1)
  const file = (await ctx.get('/api/files/' + id)).data
  assert.equal(file.description, 'source caption')
  assert.equal(file.ai_description, 'Sparkling carousel')
  assert.equal(file.tags.find((tag) => tag.name === 'Kinetic').confidence, 0.96)
  const second = claim(db, run.id, agent, 'worker', ctx.baseUrl)
  await download(db, second)
  assert.deepEqual(submitVideo(second, tags.slice(0, 1)).added, ['Animation style / Kinetic'])
  control(db, run.id, 'undo', actor)
  assert.equal(await search(), 0)
})

test('automatic checkpoints pause outstanding work, ignore previews and reset after acknowledgement', async (t) => {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const { db } = ctx
  for (let i = 0; i < 3; i++) addFile(ctx, i + '.mp4')
  const agent = { name: 'test', tokenId: null }
  const category_id = db
    .prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Shape','expand')")
    .run().lastInsertRowid
  const run = startRun(db, { name: 'Checkpoints', failure_limit: 1, tag_limit: 1 })
  const claimOne = () => claim(db, run.id, agent, 'one', ctx.baseUrl)
  const a = claimOne(),
    b = claimOne()
  const data = { model: 'mock', lease: a.lease, outcome: 'failed', evidence: 'failed', dry_run: true }
  submit(db, data, agent)
  assert.equal(summary(db, run.id).state, 'active')
  submit(db, { ...data, dry_run: false }, agent)
  assert.equal(summary(db, run.id).state, 'paused')
  assert.equal((await fetch(b.url)).status, 410)
  control(db, run.id, 'resume', { label: 'admin' })
  const c = claimOne()
  await download(db, c)
  submit(
    db,
    {
      ...data,
      outcome: 'done',
      lease: c.lease,
      dry_run: false,
      watched_full_video: true,
      tags: [{ category_id, name: 'Circle', confidence: 0.9 }],
    },
    agent,
  )
  assert.match(summary(db, run.id).pause_reason, /new tags/)
  assert.equal(summary(db, run.id).counts.pending, 1)
})

test('visual similarity separates color from motion', async () => {
  const { describe, distance } = await import('../src/services/visualSimilarity.js')
  const frame = (r, b) => Buffer.from(Array(96).fill([r, 0, b]).flat())
  const red = frame(255, 0),
    blue = frame(0, 255)
  const fixed = describe([Buffer.concat([red, red])])
  const different = describe([Buffer.concat([blue, blue])])
  const changing = describe([Buffer.concat([red, blue])])
  assert.equal(distance(fixed, different, 'motion'), 0)
  assert(distance(fixed, changing, 'motion') > 0)
  assert(distance(fixed, different, 'look') > distance(fixed, changing, 'look'))
})

test('notes undo keeps catalog links and tag undo restores provenance for catalog undo', async (t) => {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const { db } = ctx
  const file_id = addFile(ctx, 'undo.mp4')
  const run = startRun(db, { name: 'Undo' })
  const tag = db.prepare("INSERT INTO tags(category_id,name) SELECT id,'Test' FROM tag_categories WHERE name='Brand'").run().lastInsertRowid
  db.prepare("INSERT INTO file_tags(file_id, tag_id, source, confidence, catalog_run) VALUES(?,?,'agent',0.91,?)").run(file_id, tag, run.id)
  const link = () => db.prepare('SELECT * FROM file_tags WHERE file_id=?').get(file_id)
  const before = link()
  const { runBatch } = await import('../src/services/agentUpdates.js')
  const { undoPlan } = await import('../src/services/catalog/catalogUndo.js')
  const update = (changes) => runBatch(db, { updates: [{ file_id, ...changes }] }, { agent: { name: 'test' } }).body.activity_id
  db.exec("CREATE TEMP TRIGGER untouched BEFORE DELETE ON file_tags BEGIN SELECT RAISE(ABORT, 'unexpected delete'); END")
  revertActivity(db, update({ notes: 'notes' }))
  db.exec('DROP TRIGGER untouched')
  assert.deepEqual(link(), before)
  assert.equal(undoPlan(db, run.id).remove_links.length, 1)
  const remove = update({ remove_tag_ids: [tag] })
  assert.equal(link(), undefined)
  revertActivity(db, remove)
  assert.deepEqual(link(), before)
  control(db, run.id, 'undo', { label: 'user' })
  assert.equal(link(), undefined)
})
