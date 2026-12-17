import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { addFile, startTestServer } from './helpers.js'
import { claim, control, resolveReview, startRun, submit } from '../src/services/catalog/catalog.js'
import { planSelection } from '../src/services/catalog/catalogSelection.js'
import { previewMomentUndo, proposeCatalogMoments } from '../src/services/catalog/catalogMoments.js'
import { createMoment, updateMoment } from '../src/services/moments.js'
import { decideProposals, listProposals, submitProposals } from '../src/services/proposals.js'
import { revertActivity } from '../src/services/activity.js'
import { applyBaseSchema } from '../src/db/schema.js'
import { migrations, runMigrations } from '../src/db/migrations.js'

const actor = { label: 'Reviewer' }
const agent = { name: 'Catalog' }
const cue = (title, extra = {}) => ({
  title, start_ms: 1000, end_ms: 3000, description: 'Liquid lettering expands into a geometric logo.',
  sound_cue: 'Beat at 2s', tags: ['Technique/Wipe'], confidence: 0.92, evidence: 'At 1.5s glyphs stretch.', ...extra,
})

async function fixture(t) {
  const ctx = await startTestServer({ PUBLIC_URL: '' })
  t.after(() => ctx.close())
  const { db } = ctx
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const file = addFile(ctx, 'sample.mp4', { description: 'Original caption' })
  const category_id = db.prepare("INSERT INTO tag_categories(name) VALUES('Technique')").run().lastInsertRowid
  const wipe = db.prepare("INSERT INTO tags(category_id,name) VALUES(?,'Wipe')").run(category_id).lastInsertRowid
  const run = startRun(db, { name: 'Moments pilot', generate_moments: true })
  const item = db.prepare('SELECT * FROM catalog_items WHERE run_id=?').get(run.id)
  const propose = (moments) => db.transaction(() => proposeCatalogMoments(db, item, { moments }, agent))()
  return { ctx, db, file, category_id, wipe, run, item, propose }
}

test('by default agent moments are accepted on arrival, and run undo still removes untouched ones', async (t) => {
  const { ctx, db, file, run, propose } = await fixture(t)
  await ctx.api('PUT', '/api/settings', { moments_auto_accept: true })
  propose([cue('Kept'), cue('Removed', { start_ms: 4000, end_ms: 5000 })])
  const rows = db.prepare('SELECT id,title,review_state FROM moments WHERE file_id=? ORDER BY start_ms').all(file)
  assert.deepEqual(rows.map((r) => r.review_state), ['accepted', 'accepted'])
  assert.equal(db.prepare("SELECT count(*) n FROM analysis_proposals WHERE decision='pending'").get().n, 0)
  assert.deepEqual(db.prepare('SELECT review_state FROM moment_tags WHERE moment_id=?').all(rows[0].id), [{ review_state: 'accepted' }])
  updateMoment(db, rows[0].id, { title: 'Edited by a person', revision: 1 }, actor)
  control(db, run.id, 'undo', actor)
  assert.deepEqual(db.prepare('SELECT title FROM moments WHERE file_id=? AND deleted_at IS NULL').all(file), [{ title: 'Edited by a person' }])
})

test('v17 upgrade preserves standalone human decisions without backfilling Moment analysis', () => {
  const db = new Database(':memory:')
  try {
    applyBaseSchema(db)
    for (const migration of migrations.filter((m) => m.version <= 17)) migration.up(db)
    db.pragma('user_version=17')
    db.exec(`
      INSERT INTO files(filename,filepath,file_type) VALUES('legacy.mp4','/legacy.mp4','video');
      INSERT INTO catalog_runs(name,scope) VALUES('legacy pilot','all');
      INSERT INTO catalog_items(run_id,file_id,filename,revision,state) VALUES(1,1,'legacy.mp4',1,'done');
      INSERT INTO media_analysis_runs(file_id) VALUES(1);
      INSERT INTO moments(file_id,run_id,start_ms,end_ms,title) VALUES(1,1,500,3000,'Existing');
      INSERT INTO analysis_proposals(run_id,moment_id,kind,decision) VALUES(1,1,'moment','accepted');
    `)
    runMigrations(db)
    runMigrations(db)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
    assert.equal(db.prepare('SELECT moments_analyzed FROM catalog_items').get().moments_analyzed, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM catalog_moment_decisions').get().n, 0)
    const [existing] = listProposals(db, 1, { state: 'all' }).suggestions
    assert.equal(existing.decision, 'accepted')
    assert.equal(existing.run.catalog_run, null)
    assert.equal(existing.moment.title, 'Existing')
  } finally {
    db.close()
  }
})

test('catalog-only lease previews and commits tags, analysis and drafts atomically', async (t) => {
  const { ctx, db, file, category_id, run } = await fixture(t)
  const token = (await ctx.post('/api/tokens', { name: 'catalog', catalog_only: true })).data.token
  const headers = { Authorization: 'Bearer ' + token }
  const api = (path, body) => ctx.post('/api/agent/v1/' + path, body, headers)
  assert.equal((await api('files/' + file + '/analysis-proposals', {})).status, 403)
  const next = (await api('catalog/next', { run_id: run.id, owner: 'test' })).data
  assert.equal(next.file_id, file)
  assert.ok(next.generate_moments)
  assert.ok(next.url.startsWith(ctx.baseUrl + '/'))
  await (await fetch(next.url)).arrayBuffer()
  for (let n = 0; n < 100 && !db.prepare('SELECT delivered FROM catalog_items').get().delivered; n++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const draft = cue('Elastic wipe', { tags: ['Technique/Wipe', 'Technique/Stretch'] })
  const submit = (extra = {}) => api('catalog/submit', {
    lease: next.lease, model: 'test', prompt_version: 'fixture-1', dry_run: false,
    watched_full_video: true, outcome: 'done', evidence: '0s lettering, 5s product, 9s logo',
    ai_description: 'Lettering animates into a logo.',
    tags: ['Wipe', 'Stretch'].map((name) => ({ name, category_id, confidence: 0.98 })),
    moments: [draft], ...extra,
  })
  const empty = () => {
    for (const table of ['media_analysis_runs', 'moments', 'analysis_proposals', 'moment_tags', 'file_tags']) {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0, table)
    }
  }
  for (const bad of [{ end_ms: 10001 }, { start_ms: 0.5 }, { confidence: 1.1 }, { evidence: '' }]) {
    assert.equal((await submit({ moments: [draft, cue('Bad', bad)] })).status, 400)
    empty()
  }
  const preview = await submit({ dry_run: true })
  assert.equal(preview.status, 200, JSON.stringify(preview.data))
  assert.equal(preview.data.moments.proposed, 1)
  assert.equal(preview.data.moments.skipped[0].reason, 'awaiting_taxonomy')
  empty()
  // A stale preview fails after the nested draft transaction. Everything must roll back.
  assert.equal((await submit({ preview_hash: preview.data.preview_hash, moments: [cue('Changed')] })).status, 409)
  empty()
  const saved = await submit({ preview_hash: preview.data.preview_hash })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))
  assert.equal((await submit()).status, 409)
  const info = db.prepare('SELECT * FROM media_analysis_runs').get()
  assert.deepEqual([info.catalog_run, info.file_id, info.media_rev, info.model, info.prompt_version], [run.id, file, 1, 'test', 'fixture-1'])
  assert.equal(db.prepare('SELECT moments_analyzed FROM catalog_items').get().moments_analyzed, 1)
  assert.equal(db.prepare('SELECT description FROM files').get().description, 'Original caption')
  const suggestions = () => listProposals(db, file).suggestions
  const [s] = suggestions()
  assert.equal(suggestions().length, 1)
  assert.equal(s.run.catalog_run, run.id)
  assert.equal(s.decision, 'pending')
  assert.equal(s.confidence, draft.confidence)
  assert.deepEqual(s.unresolved_tags, ['Technique/Stretch'])
  assert.equal(s.tags.length, 1)
  assert.equal((await ctx.get('/api/moments/search?q=elastic')).data.total_moments, 0)
  resolveReview(db, run.id, file, true, actor)
  const [ready] = suggestions()
  assert.deepEqual(ready.unresolved_tags, [])
  assert.deepEqual(ready.tags.map((tag) => tag.name).sort(), ['Stretch', 'Wipe'])
  decideProposals(db, file, { accept: [s.proposal_id], reject: [ready.tags[0].proposal_id] }, actor)
  assert.equal((await ctx.get('/api/moments/search?q=elastic')).data.total_moments, 1)
  assert.equal((await ctx.get('/api/files/' + file + '/moments')).data.moments[0].tags.length, 1)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
})

test('deduplication respects human and agent decisions, allows overlap and scopes to original revision', async (t) => {
  const { db, file, run, propose, item, wipe } = await fixture(t)
  db.prepare("INSERT INTO catalog_aliases(category_id,alias,tag_id) SELECT category_id,'reveal',id FROM tags WHERE id=?").run(wipe)
  createMoment(db, file, cue('Manual'), actor)
  submitProposals(db, file, { idempotency_key: 'agent', moments: [cue('No'), cue('Yes'), cue('Pending')] }, actor)
  const [no, yes] = listProposals(db, file).suggestions
  decideProposals(db, file, { reject: [no.proposal_id], accept: [yes.proposal_id] }, actor)
  const clip = cue('Overlap', { start_ms: 2000, tags: ['Technique/Reveal'] })
  const report = propose([cue('MANUAL'), cue(' no '), cue('Yes'), cue('Pending'), clip, clip])
  assert.equal(report.proposed, 1)
  assert.deepEqual(report.skipped.map((r) => r.reason),
    ['already_exists', 'previously_rejected', 'already_accepted', 'already_proposed', 'duplicate_in_request'])
  propose([clip])
  assert.equal(db.prepare('SELECT count(*) n FROM catalog_moment_decisions').get().n, 1)
  const draft = listProposals(db, file).suggestions.find((s) => s.run.catalog_run === run.id)
  assert.equal(draft.tags[0].tag_id, wipe)
  db.prepare('UPDATE files SET media_rev=media_rev+1').run()
  assert.throws(() => decideProposals(db, file, { accept: [draft.proposal_id] }, actor), /original changed/)
  const replacement = startRun(db, { name: 'Replacement', generate_moments: true })
  const fresh = proposeCatalogMoments(db, { ...item, run_id: replacement.id, revision: 2 },
    { moments: [clip, cue('No'), cue('Yes')] }, agent)
  assert.equal(fresh.proposed, 3)
})

test('run undo removes only pristine drafts, retaining human decisions, edits and unrelated Moments', async (t) => {
  const { ctx, db, file, run, propose } = await fixture(t)
  createMoment(db, file, cue('Manual'), actor)
  propose(['Keep', 'Reject', 'Review later', 'Withdraw'].map((name) => cue(name)))
  const [accept, reject, edited, pending] = listProposals(db, file).suggestions
  const reviewed = decideProposals(db, file, {
    accept: [accept.proposal_id], reject: [reject.proposal_id],
    edits: { [accept.proposal_id]: { start_ms: 1100, title: 'Approved', revision: 1 } },
  }, actor)
  updateMoment(db, accept.moment.id, { title: 'By hand', revision: 2 }, actor)
  assert.throws(() => revertActivity(db, reviewed.activity_id, { by: actor }), /Later edits/)
  updateMoment(db, edited.moment.id, { title: 'Edited draft', revision: 1 }, actor)
  const plan = previewMomentUndo(db, run.id)
  assert.deepEqual(plan.remove.map((r) => r.moment_id), [pending.moment.id])
  assert.deepEqual(plan.preserve.map((r) => r.decision), ['accepted', 'rejected', 'pending'])
  const path='/api/catalog/'+run.id
  const preview=(await ctx.get(path+'/undo-preview')).data
  assert.equal(preview.moments.remove.length,1)
  assert.equal(db.prepare('SELECT withdrawn_moments FROM catalog_items').get().withdrawn_moments,null)
  control(db, run.id, 'undo', actor,{undo_hash:preview.undo_hash})
  const [history]=(await ctx.get(path+'/report')).data.items[0].withdrawn_moments
  assert.equal(history.title,'Withdraw')
  assert.equal(history.tags[0].name,'Wipe')
  assert.equal(history.evidence,'At 1.5s glyphs stretch.')
  assert.deepEqual(db.prepare('SELECT title FROM moments ORDER BY id').all().map((m) => m.title),
    ['Manual', 'By hand', 'Reject', 'Edited draft'])
  assert.equal(listProposals(db, file).pending_count, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM analysis_proposals WHERE moment_id IS NULL').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM moment_tags').get().n, 3)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
})

test('empty Moment analysis is explicit and feature gating never changes settings', async (t) => {
  const { ctx, db, propose, run, file } = await fixture(t)
  assert.throws(() => propose(), /Include moments/)
  assert.deepEqual(propose([]), { proposed: 0, skipped: [] })
  const worker = { ...agent, tokenId: null }
  const { lease } = claim(db, run.id, worker, 'test', ctx.baseUrl)
  db.prepare('UPDATE catalog_items SET delivered=? WHERE lease=?').run(Date.now(), lease)
  const decision = { lease, model: 'fixture', dry_run: false, watched_full_video: true,
    outcome: 'review', evidence: 'A static frame throughout.' }
  assert.throws(() => submit(db, decision, worker), /Include moments/)
  submit(db, { ...decision, moments: [] }, worker)
  assert.equal(db.prepare('SELECT moments_analyzed FROM catalog_items').get().moments_analyzed, 1)
  assert.deepEqual(planSelection(db, { missing_moments: true }).preview.selected_ids, [])
  db.prepare('UPDATE files SET media_rev=media_rev+1').run()
  assert.deepEqual(planSelection(db, { missing_moments: true }).preview.selected_ids, [file])
  await ctx.api('PUT', '/api/settings', { moments_enabled: false })
  assert.throws(() => propose([cue('Disabled')]), /turned off/)
  assert.throws(() => startRun(db, { name: 'Off', generate_moments: true }), /turned off/)
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='moments_enabled'").get().value, 'false')
})

test('reviewing a full batch of 50 overlapping ranges with multiple tags is one undoable decision', async (t) => {
  const { db, category_id, file, propose } = await fixture(t)
  const tags = ['Technique/Wipe']
  for (const name of ['Liquid', 'Stretch', 'Warp']) {
    db.prepare('INSERT INTO tags(category_id,name) VALUES(?,?)').run(category_id, name)
    tags.push('Technique/' + name)
  }
  const ranges = Array.from({ length: 50 }, (_, i) => cue('Detail ' + i, { start_ms: 1000 + i * 20, tags }))
  assert.equal(propose(ranges).proposed, 50)
  const accept = listProposals(db, file).suggestions.flatMap((s) => [s.proposal_id, ...s.tags.map((tag) => tag.proposal_id)])
  assert.equal(accept.length, 250)
  const review = decideProposals(db, file, { accept }, actor)
  assert.equal(review.pending_count, 0)
  revertActivity(db, review.activity_id, { by: actor })
  assert.equal(listProposals(db, file).pending_count, 50)
})

test('v19 upgrade keeps existing links, honors later confirmations and repairs preflight usage', () => {
  const db = new Database(':memory:')
  try {
    applyBaseSchema(db)
    for (const migration of migrations.filter((m) => m.version <= 19)) migration.up(db)
    db.exec(`
      PRAGMA user_version=19;
      INSERT INTO files(id,filename,filepath,media_rev,file_type) VALUES(1,'clip.mp4','clip.mp4',2,'video');
      INSERT INTO tag_categories(id,name) VALUES(100,'Shape');
      INSERT INTO tags(id,category_id,name) VALUES(100,100,'Circle'),(101,100,'Square');
      INSERT INTO catalog_runs(id,name,scope) VALUES(1,'Old','all'),(2,'Later','all');
      INSERT INTO catalog_items(run_id,file_id,filename,revision,state,result)
        VALUES(1,1,'clip.mp4',1,'done','{}'),(2,1,'clip.mp4',2,'done','{"existing":["Shape / Square"]}');
      INSERT INTO file_tags(file_id,tag_id,source,catalog_run) VALUES(1,100,'agent',1),(1,101,'agent',1);
      INSERT INTO catalog_failures(run_id,file_id,decision) VALUES(1,1,'{"failure_code":"media_changed","usage":null}');
    `)
    runMigrations(db)
    assert.deepEqual(db.prepare('SELECT tag_id,catalog_run,catalog_revision FROM file_tags ORDER BY tag_id').all(),
      [{ tag_id: 100, catalog_run: 1, catalog_revision: 1 }, { tag_id: 101, catalog_run: 2, catalog_revision: 2 }])
    // A restored snapshot drops only the stale link. The rest of the undo applies.
    db.exec(`INSERT INTO tags(id,category_id,name) VALUES(200,100,'Star');
      DELETE FROM file_tags WHERE tag_id=100;
      INSERT INTO file_tags(file_id,tag_id,source,catalog_run) VALUES(1,100,'agent',1);
      INSERT INTO file_tags(file_id,tag_id,source) VALUES(1,200,'user')`)
    assert.deepEqual(db.prepare('SELECT tag_id FROM file_tags ORDER BY tag_id').all().map((r) => r.tag_id), [101, 200])
    assert.equal(JSON.parse(db.prepare('SELECT decision FROM catalog_failures').get().decision).usage.total_tokens, 0)
  } finally {
    db.close()
  }
})
