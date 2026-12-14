import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, rmSync, utimesSync, chmodSync } from 'fs'
import path from 'path'
import { startTestServer, addFile } from './helpers.js'

let ctx, scanner, transcribe
before(async () => {
  ctx = await startTestServer()
  scanner = await import('../src/services/scanner.js')
  transcribe = await import('../src/services/transcribe.js')
})
after(() => ctx.close())

const missing = (id) => ctx.db.prepare('SELECT is_missing m FROM files WHERE id = ?').get(id).m

test('unreadable media root aborts the scan without flagging anything missing', async () => {
  const id = addFile(ctx, 'keep.mp4')
  const gone = ctx.mediaDir + '-unmounted'
  const { config } = await import('../src/config.js')
  const orig = process.env.MEDIA_DIR
  process.env.MEDIA_DIR = gone // config reads env lazily
  try {
    assert.equal(config.mediaDir, gone)
    const r = await scanner.runScan()
    assert.equal(r.aborted, true)
    assert.equal(r.missing, 0)
  } finally { process.env.MEDIA_DIR = orig }
  assert.equal(missing(id), 0)
})

test('unreadable subfolder leaves its files alone; truly deleted files are still flagged', { skip: process.getuid?.() === 0 }, async () => {
  const sub = path.join(ctx.mediaDir, 'share')
  mkdirSync(sub)
  const inSub = addFile(ctx, 'a.mp4', { filepath: path.join(sub, 'a.mp4') })
  writeFileSync(path.join(sub, 'a.mp4'), 'x')
  const deleted = addFile(ctx, 'deleted.mp4', { filepath: path.join(ctx.mediaDir, 'deleted.mp4') })
  rmSync(path.join(ctx.mediaDir, 'deleted.mp4'), { force: true })
  chmodSync(sub, 0o000)
  try {
    const r = await scanner.runScan()
    assert.ok(r.errors.some((e) => e.file === sub))
    assert.equal(missing(inSub), 0)
    assert.equal(missing(deleted), 1)
  } finally { chmodSync(sub, 0o755) }
})

test('replacing a file at the same path bumps media_rev and drops its transcript', async () => {
  const fp = path.join(ctx.mediaDir, 'swap.mp4')
  const id = addFile(ctx, 'swap.mp4', { filepath: fp })
  writeFileSync(fp, 'one')
  utimesSync(fp, 1000, 1000)
  await scanner.runScan() // records fingerprint, no change
  assert.equal(ctx.db.prepare('SELECT media_rev r FROM files WHERE id = ?').get(id).r, 1)
  ctx.db.prepare("INSERT INTO transcripts (file_id, text, segments_json, has_speech, model) VALUES (?, 'old words', '[]', 1, 'x')").run(id)

  writeFileSync(fp, 'two-different')
  utimesSync(fp, 2000, 2000)
  const r = await scanner.runScan()
  assert.equal(r.updated, 1)
  assert.equal(ctx.db.prepare('SELECT media_rev r FROM files WHERE id = ?').get(id).r, 2)
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM transcripts WHERE file_id = ?').get(id).n, 0)

  const again = await scanner.runScan()
  assert.equal(again.updated, 0)
})

test('a transcript from an older media_rev is not served from cache', async () => {
  const id = addFile(ctx, 'stale.mp4')
  ctx.db.prepare('UPDATE files SET media_rev = 3 WHERE id = ?').run(id)
  ctx.db.prepare("INSERT INTO transcripts (file_id, text, segments_json, has_speech, model, media_rev) VALUES (?, 'old', '[]', 1, 'x', 2)").run(id)
  const file = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(id)
  const r = await transcribe.getTranscript(ctx.db, file)
  assert.notEqual(r.cached, true) // recomputed (here: 'no audio' since the file is not real media)
})
