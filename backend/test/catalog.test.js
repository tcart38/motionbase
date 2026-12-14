import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'
import { startRun, summary, claim, submit, control, resolveReview } from '../src/services/catalog.js'
import { revertActivity } from '../src/services/activity.js'

// A loopback client can read the final byte before Node emits the server's finish event.
async function download(db, item) {
  const response = await fetch(item.url)
  assert.equal(response.status, 200)
  assert.equal((await response.arrayBuffer()).byteLength, item.bytes)
  for (let i = 0; i < 100; i++) {
    if (db.prepare('SELECT delivered FROM catalog_items WHERE lease=?').get(item.lease)?.delivered) return
    await new Promise(resolve => setTimeout(resolve, 10))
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
  const tag = { category_id: cat, name: 'ACME' }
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
  const second = startRun(db, { name: 'Repeat' })
  const old = claim(db, second.id, agent, 'owner', ctx.baseUrl)
  db.prepare('UPDATE files SET media_rev=2').run()
  assert.equal((await fetch(old.url)).status, 410)
  const { runBatch } = await import('../src/services/agentUpdates.js')
  const { body } = runBatch(db, { updates: [{ file_id: id, notes: 'test' }] }, { agent, action: 'files.bulk' })
  db.prepare("UPDATE files SET notes='later'").run()
  assert.throws(() => revertActivity(db, body.activity_id), /changed after/)
})
