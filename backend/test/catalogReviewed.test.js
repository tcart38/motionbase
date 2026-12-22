import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'
import { startRun, claim, submit, control, resolveReview } from '../src/services/catalog/catalog.js'
import { undoPlan } from '../src/services/catalog/catalogUndo.js'
import * as migration from '../src/db/migrations/022-catalog-reviewed.js'

const agent = { name: 'bot', tokenId: null }
const actor = { label: 'admin' }

async function setup(t, names) {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const { db } = ctx
  const category_id = db
    .prepare("INSERT INTO tag_categories(name,catalog_policy) VALUES('Shape','expand')")
    .run().lastInsertRowid
  db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Circle')").run(category_id)
  const ids = names.map((name) => addFile(ctx, name))
  const file = (id) => db.prepare('SELECT * FROM files WHERE id=?').get(id)
  // Claim the next video of a run and commit a decision for it.
  const decide = async (run, { outcome = 'done', confidence = 0.99 } = {}) => {
    const video = claim(db, run.id, agent, 'worker', ctx.baseUrl)
    if (outcome !== 'failed') {
      await (await fetch(video.url)).arrayBuffer()
      for (let i = 0; i < 100 && !db.prepare('SELECT delivered FROM catalog_items WHERE lease=?').get(video.lease).delivered; i++)
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const body = {
      lease: video.lease,
      model: 'mock',
      evidence: 'A circle grows from 0:00 to 0:10 across the whole frame.',
      ai_description: 'A single circle grows from the centre of a plain background until it fills it.',
      outcome,
      watched_full_video: outcome !== 'failed',
      tags: outcome === 'failed' ? [] : [{ category_id, name: 'Circle', confidence }],
    }
    const before = file(video.file_id).reviewed_at
    submit(db, { ...body, dry_run: true }, agent)
    assert.equal(file(video.file_id).reviewed_at, before, 'a preview marks nothing')
    submit(db, { ...body, dry_run: false }, agent)
    return video.file_id
  }
  const newRun = (options = {}) =>
    startRun(db, { name: 'run', quality: { min_tags: 0 }, exclude_completed: false, ...options })
  const inbox = async () => (await ctx.get('/api/files/counts')).data.inbox
  return { ctx, db, ids, file, decide, newRun, inbox }
}

test('a finished catalog decision leaves the Inbox; undo restores it', async (t) => {
  const { db, ids, file, decide, newRun, inbox } = await setup(t, ['a.mp4', 'failed.mp4', 'review.mp4', 'flag.mp4', 'human.mp4'])
  const [a, failed, review, flagged, human] = ids
  db.prepare("UPDATE files SET flagged_at=datetime('now'), flag_reason='look' WHERE id=?").run(flagged)
  db.prepare("UPDATE files SET reviewed_at='2020-01-01 00:00:00', reviewed_by='user' WHERE id=?").run(human)
  const run = newRun()
  assert.equal(await inbox(), 4)
  await decide(run)
  await decide(run, { outcome: 'failed' })
  await decide(run, { confidence: 0.1 })
  await decide(run)
  await decide(run)
  assert.equal(file(a).reviewed_by, 'agent:worker')
  assert.equal(file(failed).reviewed_at, null)
  assert.equal(file(review).reviewed_at, null)
  assert.equal(file(flagged).reviewed_at, null)
  assert.equal(file(flagged).flag_reason, 'look')
  assert.equal(file(human).reviewed_at, '2020-01-01 00:00:00')
  assert.equal(file(human).reviewed_by, 'user')
  assert.equal(await inbox(), 3)

  // Approving the waiting suggestion finishes that video too.
  resolveReview(db, run.id, review, true, actor)
  assert.ok(file(review).reviewed_at)
  assert.equal(await inbox(), 2)

  // A person reviews one of them afterwards: undo keeps it.
  db.prepare("UPDATE files SET reviewed_by='user' WHERE id=?").run(review)
  const plan = undoPlan(db, run.id)
  assert.deepEqual(plan.reset_reviews, [{ file_id: a }])
  assert.ok(file(a).reviewed_at, 'preview changes nothing')
  control(db, run.id, 'undo', actor, { undo_hash: plan.undo_hash })
  assert.equal(file(a).reviewed_at, null)
  assert.equal(file(a).agent_reviewed_at, null)
  assert.equal(file(a).needs_tagging, 1)
  assert.ok(file(review).reviewed_at)
  assert.equal(file(human).reviewed_by, 'user')
})

test('confirmation mode keeps the video in the Inbox as needs_review', async (t) => {
  const { db, ids, file, decide, newRun, inbox } = await setup(t, ['a.mp4'])
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('agent_requires_confirmation','true')").run()
  const run = newRun()
  await decide(run)
  assert.equal(file(ids[0]).agent_reviewed_at, null, 'nothing is applied yet')
  resolveReview(db, run.id, ids[0], true, actor)
  assert.ok(file(ids[0]).agent_reviewed_at)
  assert.equal(file(ids[0]).reviewed_at, null)
  assert.equal(await inbox(), 1)
  control(db, run.id, 'undo', actor)
  assert.equal(file(ids[0]).agent_reviewed_at, null)
})

test('a later run keeps the video reviewed when the first is undone', async (t) => {
  const { db, ids, file, decide, newRun } = await setup(t, ['a.mp4'])
  const first = newRun()
  await decide(first)
  const second = newRun()
  await decide(second)
  control(db, first.id, 'undo', actor)
  assert.ok(file(ids[0]).reviewed_at)
  control(db, second.id, 'undo', actor)
  assert.equal(file(ids[0]).reviewed_at, null)
})

test('migration 22 marks only videos whose catalog result is finished', async (t) => {
  const names = ['ok', 'flagged', 'review', 'undone', 'replaced', 'unreviewed', 'human'].map((n) => n + '.mp4')
  const { db, ids, file, decide, newRun } = await setup(t, names)
  const [ok, flagged, review, undone, replaced, unreviewed, human] = ids
  const run = newRun({ file_ids: ids.filter((id) => id !== undone), scope: 'ids' })
  for (const id of ids.filter((id) => id !== undone)) await decide(run, { confidence: id === review ? 0.1 : 0.99 })
  const gone = newRun({ file_ids: [undone], scope: 'ids' })
  await decide(gone)
  control(db, gone.id, 'undo', actor)
  // Rewind to how these rows looked before runs marked videos reviewed.
  db.exec('UPDATE files SET reviewed_at=NULL, reviewed_by=NULL, agent_reviewed_at=NULL, needs_tagging=1')
  db.exec("DELETE FROM file_events WHERE action IN ('unreviewed','reviewed')")
  db.exec('ALTER TABLE catalog_items DROP COLUMN review_set')
  db.prepare("UPDATE files SET flagged_at=datetime('now') WHERE id=?").run(flagged)
  db.prepare('UPDATE files SET media_rev=media_rev+1 WHERE id=?').run(replaced)
  db.prepare("INSERT INTO file_events(file_id,action) VALUES(?,'unreviewed')").run(unreviewed)
  db.prepare("UPDATE files SET reviewed_at='2020-01-01 00:00:00', reviewed_by='user' WHERE id=?").run(human)

  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('agent_requires_confirmation','true')").run()
  migration.up(db)
  assert.equal(file(ok).reviewed_at, null)
  db.prepare("UPDATE settings SET value='false' WHERE key='agent_requires_confirmation'").run()
  db.exec('ALTER TABLE catalog_items DROP COLUMN review_set')
  migration.up(db)
  assert.equal(file(ok).reviewed_by, 'agent:worker')
  assert.equal(file(ok).needs_tagging, 0)
  for (const id of [flagged, review, undone, replaced, unreviewed]) assert.equal(file(id).reviewed_at, null, String(id))
  assert.equal(file(human).reviewed_by, 'user')

  // Undoing an older run puts its video back.
  control(db, run.id, 'undo', actor)
  assert.equal(file(ok).reviewed_at, null)
  assert.equal(file(ok).needs_tagging, 1)
})
