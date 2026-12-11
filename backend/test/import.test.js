import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, unlinkSync } from 'fs'
import { spawnSync } from 'child_process'
import http from 'http'
import os from 'os'
import path from 'path'
import { startTestServer, hasFfmpeg } from './helpers.js'

const importRoot = mkdtempSync(path.join(os.tmpdir(), 'mb-import-src-'))
let ctx, H, srv, srvUrl
const hasYtdlp = spawnSync('python3', ['-m', 'yt_dlp', '--version']).status === 0

before(async () => {
  ctx = await startTestServer({ IMPORT_DIR: importRoot })
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'importer' })).data.token}` }
  mkdirSync(path.join(importRoot, 'brandA/sub'), { recursive: true })
  for (const f of ['a.mp4', 'sub/b.mov', 'note.txt']) writeFileSync(path.join(importRoot, 'brandA', f), 'x' + f)
  if (hasFfmpeg) {
    const out = path.join(importRoot, 'remote.mp4')
    spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x90:rate=10', '-pix_fmt', 'yuv420p', '-y', out])
    srv = http.createServer((req, res) => {
      if (req.url === '/remote.mp4' && existsSync(out)) { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(require_read(out)) }
      res.writeHead(404); res.end('nope')
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    srvUrl = `http://127.0.0.1:${srv.address().port}`
  }
})
after(async () => { srv?.close(); await ctx.close(); rmSync(importRoot, { recursive: true, force: true }) })

import { readFileSync } from 'fs'
const require_read = (p) => readFileSync(p)

const A = '/api/agent/v1'
async function waitJob(id) {
  for (let i = 0; i < 200; i++) {
    const j = (await ctx.get(`${A}/import/jobs/${id}`, H)).data
    if (j.done) return j
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail('job did not finish')
}

test('import endpoints need a token', async () => {
  assert.equal((await ctx.post(`${A}/import/urls`, { urls: ['http://x'] })).status, 401)
  assert.equal((await ctx.get(`${A}/import/jobs`)).status, 401)
})

test('folder import: validation and path allow-list', async () => {
  assert.equal((await ctx.post(`${A}/import/folder`, {}, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/folder`, { path: path.join(importRoot, 'nope') }, H)).status, 404)
  assert.equal((await ctx.post(`${A}/import/folder`, { path: os.tmpdir() }, H)).status, 403)
  assert.equal((await ctx.post(`${A}/import/folder`, { path: '/etc' }, H)).status, 403)
  assert.equal((await ctx.post(`${A}/import/folder`, { path: path.join(importRoot, 'brandA'), mode: 'move' }, H)).status, 400)
  // ../ traversal out of the allowed root is resolved before checking
  assert.equal((await ctx.post(`${A}/import/folder`, { path: path.join(importRoot, '..') }, H)).status, 403)
})

test('folder import copies media (recursively, skipping non-media) and is idempotent', async () => {
  const r = await ctx.post(`${A}/import/folder`, { path: path.join(importRoot, 'brandA') }, H)
  assert.equal(r.status, 202)
  assert.equal(r.data.items.length, 2)
  const j = await waitJob(r.data.id)
  assert.equal(j.counts.imported, 2)
  assert.ok(j.items.every((i) => i.file_id))
  assert.ok(existsSync(path.join(ctx.mediaDir, 'imports/brandA/sub/b.mov')))
  const row = ctx.db.prepare('SELECT upload_source FROM files WHERE id = ?').get(j.items[0].file_id)
  assert.equal(row.upload_source, 'import')

  const again = await waitJob((await ctx.post(`${A}/import/folder`, { path: path.join(importRoot, 'brandA') }, H)).data.id)
  assert.equal(again.counts.duplicate, 2)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM files WHERE filepath LIKE '%imports/brandA%'").get().n, 2)

  const list = (await ctx.get(`${A}/import/jobs`, H)).data.jobs
  assert.ok(list.length >= 2 && list[0].items === undefined)
  assert.equal((await ctx.get(`${A}/import/jobs/nope`, H)).status, 404)
})

test('folder import of a folder already inside the media dir just indexes it', async () => {
  mkdirSync(path.join(ctx.mediaDir, 'existing'))
  writeFileSync(path.join(ctx.mediaDir, 'existing/z.mp4'), 'z')
  const j = await waitJob((await ctx.post(`${A}/import/folder`, { path: path.join(ctx.mediaDir, 'existing') }, H)).data.id)
  assert.equal(j.counts.in_place, 1)
  assert.ok(j.items[0].file_id)
})

test('scanner restores a file that was flagged missing and came back', async () => {
  const p = path.join(ctx.mediaDir, 'existing/z.mp4')
  const { runScan } = await import('../src/services/scanner.js')
  unlinkSync(p)
  assert.equal((await runScan()).missing, 1)
  writeFileSync(p, 'z')
  const res = await runScan()
  assert.equal(res.restored, 1)
  assert.deepEqual(res.errors, [])
  assert.equal(ctx.db.prepare('SELECT is_missing FROM files WHERE filepath = ?').get(p).is_missing, 0)
})

test('url import validates input, reports per-item errors, de-duplicates', { skip: !hasYtdlp || !hasFfmpeg }, async () => {
  assert.equal((await ctx.post(`${A}/import/urls`, { urls: [] }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/urls`, { urls: Array(501).fill('http://x') }, H)).status, 400)

  const r = await ctx.post(`${A}/import/urls`, { urls: [`${srvUrl}/remote.mp4`, `${srvUrl}/missing.mp4`, 'ftp://nope', `${srvUrl}/remote.mp4`] }, H)
  assert.equal(r.status, 202)
  assert.equal(r.data.items.length, 3) // in-request duplicate collapsed
  const j = await waitJob(r.data.id)
  assert.equal(j.counts.imported, 1)
  assert.equal(j.counts.failed, 2)
  assert.ok(j.items.find((i) => i.status === 'failed' && i.error))
  const ok = j.items.find((i) => i.status === 'imported')
  assert.equal(ctx.db.prepare('SELECT source_url FROM files WHERE id = ?').get(ok.file_id).source_url, `${srvUrl}/remote.mp4`)

  const again = (await ctx.post(`${A}/import/urls`, { urls: [`${srvUrl}/remote.mp4`] }, H)).data
  assert.equal(again.items[0].status, 'duplicate')
  assert.equal(again.items[0].file_id, ok.file_id)
  const onlyProblems = (await ctx.get(`${A}/import/jobs/${j.id}?only_problems=1`, H)).data
  assert.ok(onlyProblems.items.every((i) => i.status === 'failed'))
})
