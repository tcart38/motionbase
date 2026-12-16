import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { utimesSync } from 'fs'
import { spawnSync } from 'child_process'
import path from 'path'
import { startTestServer, addFile, hasFfmpeg } from './helpers.js'

let ctx, scanner, fp
before(async () => {
  ctx = await startTestServer({ SCAN_INTERVAL: '0' })
  scanner = await import('../src/services/scanner.js')
  fp = await import('../src/services/fingerprint.js')
})
after(() => ctx.close())

const row = (id) => ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(id)
const hex = () => Array.from({ length: 80 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
const addFp = (name, fingerprint) => addFile(ctx, name, { fingerprint, filepath: path.join(ctx.dataDir, name) }) // rows only, no media on disk

test('duplicate detection: 1,000 distinct fingerprints finish without matches', async () => {
  for (let i = 0; i < 1000; i++) addFp(`d${i}.mp4`, hex())
  const r = await fp.findDuplicateGroups(ctx.db, { budget: 0 })
  assert.equal(r.groups.length, 0)
  assert.equal(r.videos_scanned, 1000)
  ctx.db.exec('DELETE FROM files')
})

test('duplicate detection: 600 identical fingerprints form one group without overflowing the stack', async () => {
  const same = hex()
  for (let i = 0; i < 600; i++) addFp(`s${i}.mp4`, same)
  const r = await fp.findDuplicateGroups(ctx.db, { budget: 0 })
  assert.equal(r.groups.length, 1)
  assert.equal(r.groups[0].files.length, 600)
  assert.equal(r.groups[0].min_similarity, 1)
  ctx.db.exec('DELETE FROM files')
})

test('a fingerprint computed for replaced media is not saved', async () => {
  const id = addFile(ctx, 'race.mp4')
  const stale = row(id) // read before the replacement
  ctx.db.prepare('UPDATE files SET media_rev = media_rev + 1 WHERE id = ?').run(id)
  const r = await fp.ensureFingerprints(ctx.db, [stale])
  assert.equal(r.done + r.failed, 0)
  assert.equal(row(id).fingerprint, null)
})

test('replacing media clears the fingerprint and swaps the system aspect-ratio tag', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const mk = (file, size) => spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=10:duration=1`, '-pix_fmt', 'yuv420p', file])
  const file = path.join(ctx.mediaDir, 'swap.mp4')
  mk(file, '320x180')
  utimesSync(file, 1000, 1000)
  await scanner.runScan()
  const id = ctx.db.prepare("SELECT id FROM files WHERE filename = 'swap.mp4'").get().id
  const ratios = () => ctx.db.prepare(`SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id
    WHERE ft.file_id = ? AND c.name = 'Aspect Ratio'`).all(id).map((t) => t.name)
  assert.deepEqual(ratios(), ['16:9'])
  ctx.db.prepare("UPDATE files SET fingerprint = 'old' WHERE id = ?").run(id)

  mk(file, '180x320')
  utimesSync(file, 2000, 2000)
  assert.equal((await scanner.runScan()).updated, 1)
  assert.equal(row(id).fingerprint, null)
  assert.deepEqual(ratios(), ['9:16'])
})

test('a scan finishes a stub row left by a crash (video without duration)', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const file = path.join(ctx.mediaDir, 'stub.mp4')
  spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1', '-pix_fmt', 'yuv420p', file])
  const id = addFile(ctx, 'stub.mp4', { filepath: file, duration: null, width: null, height: null })
  ctx.db.prepare('UPDATE files SET file_mtime_ms = ? WHERE id = ?').run(Math.floor(Date.now()), id) // looks unchanged
  await scanner.runScan()
  assert.ok(row(id).duration > 0)
  assert.equal(row(id).media_rev, 1)
})

test('initial scan probes several files and records each exactly once', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  ctx.db.exec('DELETE FROM files')
  for (let i = 0; i < 6; i++) {
    spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=5:duration=1', '-pix_fmt', 'yuv420p', path.join(ctx.mediaDir, `n${i}.mp4`)])
  }
  const r = await scanner.runScan()
  assert.ok(r.added >= 6)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM files WHERE filename LIKE 'n_.mp4' AND duration > 0").get().n, 6)
})

test('a fresh database seeds scan_interval from SCAN_INTERVAL and keeps saved choices', async () => {
  assert.equal(ctx.db.prepare("SELECT value FROM settings WHERE key = 'scan_interval'").get().value, '0')
  const { initScheduler } = await import('../src/services/scheduler.js')
  assert.equal(initScheduler(), 0) // disabled: index.js starts no timer and no startup scan
  ctx.db.prepare("UPDATE settings SET value = '15' WHERE key = 'scan_interval'").run()
  assert.equal(initScheduler(), 15)
  ctx.db.prepare("UPDATE settings SET value = '0' WHERE key = 'scan_interval'").run()
  assert.equal(initScheduler(), 0)
})
