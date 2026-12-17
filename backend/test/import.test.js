import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, unlinkSync, readdirSync } from 'fs'
import { spawnSync } from 'child_process'
import http from 'http'
import os from 'os'
import path from 'path'
import { startTestServer, hasFfmpeg } from './helpers.js'

const importRoot = mkdtempSync(path.join(os.tmpdir(), 'mb-import-src-'))
let ctx, H, srv, srvUrl
const hasYtdlp = spawnSync('python3', ['-c', 'import yt_dlp']).status === 0

before(async () => {
  ctx = await startTestServer({ IMPORT_DIR: importRoot, ALLOW_PRIVATE_IMPORTS: '1' })
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'importer' })).data.token}` }
  mkdirSync(path.join(importRoot, 'brandA/sub'), { recursive: true })
  for (const f of ['a.mp4', 'sub/b.mov', 'note.txt']) writeFileSync(path.join(importRoot, 'brandA', f), 'x' + f)
  if (hasFfmpeg) {
    const out = path.join(importRoot, 'remote.mp4')
    spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x90:rate=10', '-pix_fmt', 'yuv420p', '-y', out])
    srv = http.createServer((req, res) => {
      if (req.url === '/playlist') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        return res.end('<html><title>Clips</title><video src="/remote.mp4"></video><video src="/other.mp4"></video></html>')
      }
      if (req.url === '/live.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
        return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:6,\nclip.ts\n')
      }
      if (['/vod.m3u8', '/vod0.ts', '/vod.key'].includes(req.url)) {
        const file = path.join(importRoot, req.url)
        if (existsSync(file)) return res.end(readFileSync(file))
      }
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

test('importFetch handles bodyless responses and rejects invalid response statuses', async (t) => {
  const { importFetch } = await import('../src/services/import/importNetwork.js')
  const server = http.createServer((req, res) => res.writeHead(Number(req.url.slice(1))).end())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  for (const status of [204, 205, 304]) {
    const { res } = await importFetch(`${base}/${status}`)
    assert.equal(res.status, status)
    assert.equal(res.body, null)
  }
  await assert.rejects(importFetch(`${base}/600`), RangeError)
})

test('LinkedIn page and metadata readers cancel oversized streams after redirects', async (t) => {
  const { fetchPage } = await import('../src/services/import/linkedinPost.js')
  const { enrichLinkedIn } = await import('../src/services/import/importMeta.js')
  const closed = Promise.withResolvers()
  let cancellations = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/') return res.writeHead(302, { Location: '/page' }).end()
    const chunk = Buffer.alloc(64 * 1024, 'x')
    let sent = 0
    const timer = setInterval(() => {
      res.write(chunk)
      if (++sent === 96) { clearInterval(timer); res.end() }
    }, 2)
    res.on('close', () => {
      clearInterval(timer)
      if (!res.writableEnded && ++cancellations === 2) closed.resolve()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/`
  await assert.rejects(fetchPage(url), /exceeds 5 MiB/)
  const info = { extractor_key: 'LinkedIn', webpage_url: url, title: 'Title | Ada | 3 comments' }
  assert.equal((await enrichLinkedIn(info)).uploader, 'Ada')
  await Promise.race([closed.promise, new Promise((resolve) => setTimeout(resolve, 1000).unref())])
  assert.equal(cancellations, 2)
})

test('folder preparation reserves the last job slot and a refused retry leaves the item intact', async (t) => {
  const { hooks, startFolderImport, startUrlImport, getJob } = await import('../src/services/import/importJobs.js')
  const failed = await waitJob(startUrlImport(['ftp://example.test/video']).id)
  assert.equal((await ctx.get(`/api/import/jobs/${failed.id}`)).status, 404)
  const gate = Promise.withResolvers()
  t.mock.method(hooks, 'download', async () => { await gate.promise; return { ok: false, error: 'stub' } })
  let last
  try {
    for (let i = 0; i < 9; i++) last = startUrlImport([`https://example.test/${i}`])
    await assert.rejects(startFolderImport(path.join(importRoot, 'missing')), { status: 404 })
    const folder = path.join(importRoot, 'empty')
    mkdirSync(folder)
    const first = startFolderImport(folder)
    await assert.rejects(startFolderImport(folder), { status: 429 })
    last = await first
    const retry = await ctx.post(`${A}/import/jobs/${failed.id}/retry`, { include_failed: true }, H)
    assert.equal(retry.status, 429)
    assert.deepEqual(getJob(failed.id), failed)
  } finally {
    gate.resolve()
    await waitJob(last.id)
  }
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

test('in-place folder imports cannot publish scratch files or their subfolders', async (t) => {
  const { importTmpRoot } = await import('../src/services/import/importJobs.js')
  const dir = path.join(importTmpRoot(), 'dl-example')
  mkdirSync(dir, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'unfinished.mp4')
  writeFileSync(file, 'partial')
  for (const folder of [importTmpRoot(), dir]) {
    const r = await ctx.post(`${A}/import/folder`, { path: folder }, H)
    assert.equal(r.status, 403)
    assert.match(r.data.error, /Hidden media folders/)
  }
  const root = await ctx.post(`${A}/import/folder`, { path: ctx.mediaDir }, H)
  const job = await waitJob(root.data.id)
  assert.ok(!job.items.some((i) => i.input === file))
  assert.equal(ctx.db.prepare('SELECT id FROM files WHERE filepath = ?').get(file), undefined)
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

test('real yt-dlp reports its version, blocks loopback and reads metadata with the LAN override', { skip: !hasYtdlp || !hasFfmpeg }, async () => {
  const { buildYtdlpArgs, fetchInfo, ytdlpVersion } = await import('../src/services/import/ytdlp.js')
  const url = `${srvUrl}/remote.mp4`
  delete process.env.ALLOW_PRIVATE_IMPORTS
  try {
    assert.match(await ytdlpVersion(), /^\d{4}\./)
    // Substitute the URL after JS validation to exercise the Python socket check itself.
    const args = buildYtdlpArgs('https://example.org/video', { infoOnly: true })
    args[args.length - 1] = url
    const blocked = spawnSync('python3', args, { encoding: 'utf8', timeout: 15000 })
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /Private network imports are disabled/)
  } finally { process.env.ALLOW_PRIVATE_IMPORTS = '1' }
  assert.equal((await fetchInfo(url))?.ext, 'mp4')
})

test('real yt-dlp rejects a playlist job and removes its scratch files', { skip: !hasYtdlp || !hasFfmpeg }, async () => {
  const { importTmpRoot } = await import('../src/services/import/importJobs.js')
  const url = `${srvUrl}/playlist`
  const r = await ctx.post(`${A}/import/urls`, { urls: [url] }, H)
  const [item] = (await waitJob(r.data.id)).items
  assert.equal(item.status, 'failed')
  assert.match(item.error, /Playlists aren't supported; import a single video URL/)
  assert.deepEqual(readdirSync(importTmpRoot()), [])
  assert.equal(ctx.db.prepare('SELECT id FROM files WHERE source_url = ?').get(url), undefined)
})

test('real yt-dlp refuses live HLS with a clear error before downloading', { skip: !hasYtdlp || !hasFfmpeg }, async () => {
  const { download } = await import('../src/services/import/ytdlp.js')
  const result = await download(`${srvUrl}/live.m3u8`, { outputDir: importRoot, timeoutMs: 15000 })
  assert.equal(result.ok, false)
  assert.match(result.error, /Live streams are not supported/)
})

test('real yt-dlp downloads AES-128 HLS through the guard', { skip: !hasYtdlp || !hasFfmpeg }, async (t) => {
  if (spawnSync('python3', ['-c', 'from Cryptodome.Cipher import AES']).status !== 0) return t.skip('pycryptodomex not installed')
  const { download } = await import('../src/services/import/ytdlp.js')
  writeFileSync(path.join(importRoot, 'vod.key'), Buffer.alloc(16, 1))
  writeFileSync(path.join(importRoot, 'keyinfo'), 'vod.key\nvod.key\n')
  const fixture = spawnSync('ffmpeg', ['-v', 'error', '-i', 'remote.mp4', '-c', 'copy', '-hls_key_info_file', 'keyinfo', 'vod.m3u8'], { cwd: importRoot })
  assert.equal(fixture.status, 0, fixture.stderr.toString())
  const result = await download(`${srvUrl}/vod.m3u8`, { outputDir: importRoot, timeoutMs: 15000 })
  assert.ok(result.ok, result.error)
  assert.equal(spawnSync('ffprobe', ['-v', 'error', result.filepath]).status, 0)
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
