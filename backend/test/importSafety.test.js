import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { promises as fs, chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'fs'
import { spawnSync } from 'child_process'
import os from 'os'
import path from 'path'
import { startTestServer, addFile, hasFfmpeg } from './helpers.js'

let ctx
before(async () => { ctx = await startTestServer() })
after(() => ctx.close())

const rejects = (p) => assert.rejects(p, /Private network imports are disabled/)

test('URL imports refuse loopback, private, link-local, metadata and IPv6 addresses', async () => {
  const { importUrl } = await import('../src/services/import/importNetwork.js')
  for (const host of ['127.0.0.1', 'localhost', 'foo.localhost', '10.1.2.3', '192.168.1.5', '172.16.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[fe80::1]', '[fd00::1]', '[64:ff9b::7f00:1]']) {
    assert.throws(() => importUrl(`http://${host}/x`), /Private network imports are disabled/, host)
  }
  assert.equal(importUrl('https://8.8.8.8/x').hostname, '8.8.8.8')
  assert.throws(() => importUrl('file:///etc/passwd'), /Not an http/)
})

test('redirects to private addresses are refused, public ones followed', async () => {
  const { importFetch } = await import('../src/services/import/importNetwork.js')
  const seen = []
  const stub = (location) => async (url) => { seen.push(url.href); return location ? new Response(null, { status: 302, headers: { location } }) : new Response('ok') }
  await rejects(importFetch('https://8.8.8.8/a', {}, stub('http://169.254.169.254/latest')))
  assert.deepEqual(seen, ['https://8.8.8.8/a']) // the metadata address was never requested
  let calls = 0
  const hop = async (url) => (calls++ === 0 ? new Response(null, { status: 301, headers: { location: '/b' } }) : new Response(url.href))
  const { res, finalUrl } = await importFetch('https://8.8.8.8/a', {}, hop)
  assert.equal(finalUrl, 'https://8.8.8.8/b'); assert.equal(await res.text(), 'https://8.8.8.8/b')
  await assert.rejects(importFetch('https://8.8.8.8/a', {}, async () => new Response(null, { status: 302, headers: { location: '/a' } })), /Too many redirects/)
})

test('a hostname that resolves to a private address is refused when connecting (DNS rebinding)', async () => {
  const { importFetch } = await import('../src/services/import/importNetwork.js')
  const srv = net.createServer((s) => s.destroy())
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const orig = dns.lookup
  let lookups = 0
  dns.lookup = (host, opts, cb) => { lookups++; cb(null, [{ address: '127.0.0.1', family: 4 }]) }
  try { await rejects(importFetch(`http://rebind.example:${srv.address().port}/`, {})) } finally { dns.lookup = orig; srv.close() }
  assert.equal(lookups, 1)
})

test('ALLOW_PRIVATE_IMPORTS lets LAN imports through', async () => {
  const { importUrl } = await import('../src/services/import/importNetwork.js')
  process.env.ALLOW_PRIVATE_IMPORTS = '1'
  try { assert.equal(importUrl('http://192.168.1.5/x').hostname, '192.168.1.5') } finally { delete process.env.ALLOW_PRIVATE_IMPORTS }
  assert.throws(() => importUrl('http://192.168.1.5/x'))
})

test('yt-dlp runs behind the network guard with a socket timeout even when private imports are allowed', async () => {
  const { buildYtdlpArgs } = await import('../src/services/import/ytdlp.js')
  const a = buildYtdlpArgs('https://example.com/v')
  assert.ok(a[0].endsWith('ytdlp_guard.py') && a.includes('--socket-timeout') && a.includes('--ignore-config') && a.at(-2) === '--')
  assert.equal(a[a.indexOf('--downloader') + 1], 'native')
  assert.equal(a[a.indexOf('--break-match-filters') + 1], '!is_live')
  assert.throws(() => buildYtdlpArgs('http://127.0.0.1/v'), /Private network/)
  process.env.ALLOW_PRIVATE_IMPORTS = '1'
  try { assert.deepEqual(buildYtdlpArgs('http://127.0.0.1/v').slice(0, 2), [a[0], '--allow-private']) } finally { delete process.env.ALLOW_PRIVATE_IMPORTS }
})

test('the python guard blocks private connections made by the downloader, including redirects it follows', async () => {
  const { blockedNetworks } = await import('../src/services/import/importNetwork.js')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-guard-'))
  const srv = net.createServer((s) => s.destroy())
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  // a stand-in yt_dlp that simply connects where it is told
  writeFileSync(path.join(dir, 'yt_dlp.py'), 'import socket, sys\ndef main():\n    socket.create_connection(("127.0.0.1", int(sys.argv[1])), 2)\n    print("connected")\n')
  const guard = path.join(path.dirname(new URL(import.meta.url).pathname), '../src/services/import/ytdlp_guard.py')
  const run = (nets) => spawnSync('python3', [guard, nets, String(srv.address().port)], { env: { ...process.env, PYTHONPATH: dir }, encoding: 'utf8' })
  try {
    const blocked = run(blockedNetworks.join(','))
    assert.notEqual(blocked.status, 0); assert.match(blocked.stderr, /Private network imports are disabled/)
    assert.match(run('10.0.0.0/8').stdout, /connected/) // sanity: the stand-in does connect when allowed
  } finally { srv.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('yt-dlp is killed on timeout and on cancel, so a hung download cannot block the queue', async () => {
  const bin = mkdtempSync(path.join(os.tmpdir(), 'mb-fakebin-'))
  writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nsleep 30 &\nsleep 30\n')
  chmodSync(path.join(bin, 'python3'), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${bin}:${oldPath}`
  try {
    const { download, fetchInfo } = await import('../src/services/import/ytdlp.js')
    let t = Date.now()
    const slow = await download('https://8.8.8.8/v', { outputDir: ctx.mediaDir, timeoutMs: 200 })
    assert.deepEqual(slow, { ok: false, error: 'yt-dlp timed out' }); assert.ok(Date.now() - t < 5000)
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 200)
    t = Date.now()
    assert.equal(await fetchInfo('https://8.8.8.8/v', ac.signal), null); assert.ok(Date.now() - t < 5000)
    const ac2 = new AbortController(); ac2.abort()
    assert.deepEqual(await download('https://8.8.8.8/v', { outputDir: ctx.mediaDir, signal: ac2.signal }), { ok: false, error: 'This operation was aborted' })
  } finally { process.env.PATH = oldPath; rmSync(bin, { recursive: true, force: true }) }
})

test('folder import placement never overwrites: same content is a duplicate, different content gets a new name', async () => {
  const { placeFile } = await import('../src/services/import/folderImport.js')
  const d = mkdtempSync(path.join(os.tmpdir(), 'mb-place-'))
  try {
    for (const mode of ['copy', 'link']) {
      const out = path.join(d, mode); mkdirSync(out)
      const a = path.join(d, `a-${mode}.mp4`), b = path.join(d, `b-${mode}.mp4`)
      writeFileSync(a, 'AAAA'); writeFileSync(b, 'BBBB') // same size, different bytes
      const dest = path.join(out, 'clip.mp4')
      const first = await placeFile(a, dest, { mode, deduplicate: true })
      assert.equal(first.dest, dest)
      assert.deepEqual(await placeFile(a, dest, { mode, deduplicate: true }), { dest, duplicate: true })
      const second = await placeFile(b, dest, { mode, deduplicate: true })
      assert.equal(second.dest, path.join(out, 'clip (2).mp4'))
      assert.equal(readFileSync(dest, 'utf8'), 'AAAA'); assert.equal(readFileSync(second.dest, 'utf8'), 'BBBB')
      assert.deepEqual(await placeFile(b, dest, { mode, deduplicate: true }), { dest: second.dest, duplicate: true })
      assert.equal(statSync(dest).ino === statSync(a).ino, mode === 'link')
    }
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('folder collisions keep a 255-byte UTF-8 name within the component limit', async (t) => {
  const { placeFile } = await import('../src/services/import/folderImport.js')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-name-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const src = path.join(dir, 'source.mp4')
  const stem = 'a'.repeat(246) + '🎥x'
  const dest = path.join(dir, stem + '.mp4')
  assert.equal(Buffer.byteLength(path.basename(dest)), 255)
  writeFileSync(dest, 'old')
  writeFileSync(src, 'new')
  const result = await placeFile(src, dest, { deduplicate: true })
  assert.equal(path.basename(result.dest), 'a'.repeat(246) + ' (2).mp4')
  assert.equal(readFileSync(dest, 'utf8'), 'old')
  assert.equal(readFileSync(result.dest, 'utf8'), 'new')
  assert.deepEqual(await placeFile(src, dest, { mode: 'copy', deduplicate: true }), { ...result, duplicate: true })
})

test('uploads: size limit, extension check, and a file is indexed even while a scan runs', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const send = async (name, bytes, type = 'video/mp4') => {
    const fd = new FormData(); fd.append('file', new Blob([bytes], { type }), name)
    const res = await fetch(ctx.baseUrl + '/api/upload', { method: 'POST', body: fd })
    return { status: res.status, data: await res.json() }
  }
  process.env.MAX_UPLOAD_BYTES = '1000'
  try {
    assert.equal((await send('big.mp4', Buffer.alloc(2000))).status, 413)
    assert.equal((await send('small.mp4', Buffer.alloc(900))).status, 200)
  } finally { delete process.env.MAX_UPLOAD_BYTES }
  assert.equal((await send('notes.txt', 'hi', 'video/mp4')).status, 400) // extension not in the scanner's lists
  assert.equal((await send('.hidden.mp4', 'hi')).status, 400)
  const { readdirSync } = await import('fs')
  assert.deepEqual(readdirSync(ctx.mediaDir).filter((n) => !['small.mp4'].includes(n) && !n.startsWith('.')), [], 'no staging or rejected files left behind')

  const { runScanAndWait } = await import('../src/services/scanner.js')
  const started = Promise.withResolvers(), release = Promise.withResolvers(), queued = Promise.withResolvers()
  const { readdir } = fs
  t.mock.method(fs, 'readdir', async (...args) => {
    started.resolve('started')
    await release.promise
    return readdir(...args)
  }, { times: 1 })
  const scanning = runScanAndWait()
  const timeout = delay(5000, 'timeout', { ref: false })
  let uploading
  try {
    assert.equal(await Promise.race([started.promise, timeout]), 'started', 'Scan did not start within 5 seconds')
    // The upload queues its indexing callback on the active scan's promise.
    t.mock.method(scanning, 'catch', (onError) => {
      queued.resolve('queued')
      return Promise.prototype.catch.call(scanning, onError)
    })
    uploading = send('during-scan.mp4', Buffer.alloc(100))
    assert.equal(await Promise.race([queued.promise, uploading, timeout]), 'queued', 'Upload did not queue indexing behind the scan within 5 seconds')
    assert.ok(!existsSync(path.join(ctx.mediaDir, 'during-scan.mp4')))
  } finally { release.resolve() }
  await scanning
  const up = await uploading
  assert.equal(up.status, 200); assert.ok(up.data.file_id, 'upload gets its id even though a scan was running')
  assert.equal(ctx.db.prepare('SELECT upload_source FROM files WHERE id = ?').get(up.data.file_id).upload_source, 'user')
  const history = (await ctx.get(`/api/files/${up.data.file_id}/history`)).data
  assert.equal(history.events[0].detail.source, 'user')
  assert.deepEqual(history.events[0].actor, { user_id: null, label: null })
  // exact-path indexing: an unrelated file dropped in the folder is not picked up by an upload
  writeFileSync(path.join(ctx.mediaDir, 'stray.mp4'), 'x')
  const up2 = await send('second.mp4', Buffer.alloc(100))
  assert.equal(up2.status, 200)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM files WHERE filename = 'stray.mp4'").get().n, 0)
})

test('uploading over a missing trashed file creates a separate visible row', async () => {
  const name = 'trashed.mp4'
  const oldId = addFile(ctx, name, { filepath: path.join(ctx.mediaDir, name), deleted_at: '2025-01-01', is_missing: 1, notes: 'old notes' })
  const row = ctx.db.prepare('SELECT * FROM files WHERE id = ?')
  const before = row.get(oldId)
  const fd = new FormData()
  fd.append('file', new Blob(['new'], { type: 'video/mp4' }), name)
  const res = await fetch(ctx.baseUrl + '/api/upload', { method: 'POST', body: fd })
  assert.equal(res.status, 200)
  const up = await res.json()
  assert.notEqual(up.file_id, oldId)
  assert.equal(up.filename, 'trashed (2).mp4')
  const file = row.get(up.file_id)
  assert.equal(file.deleted_at, null)
  assert.equal(file.is_missing, 0)
  assert.equal(file.upload_source, 'user')
  assert.equal(readFileSync(file.filepath, 'utf8'), 'new')
  assert.deepEqual(row.get(oldId), before)
  assert.ok(!existsSync(before.filepath))
})

async function browserJob(id, headers) {
  for (let i = 0; i < 300; i++) {
    const { data } = await ctx.get(`/api/import/jobs/${id}`, headers)
    if (data.done) return data
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail('browser import did not finish')
}

test('multiple yt-dlp output paths fail the job without publishing media or metadata', async (t) => {
  const { importTmpRoot } = await import('../src/services/import/importJobs.js')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-playlist-'))
  const previous = process.env.PYTHONPATH
  t.after(() => {
    if (previous === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(path.join(dir, 'yt_dlp.py'), `
import sys
from pathlib import Path
def main():
    folder = Path(sys.argv[sys.argv.index('--output') + 1]).parent
    for name in ('first', 'second'):
        (folder / (name + '.info.json')).write_text('{"id":"' + name + '"}')
        video = folder / (name + '.mp4')
        video.write_bytes(b'clip')
        print(video)
`)
  process.env.PYTHONPATH = dir
  const before = await fs.readdir(ctx.mediaDir)
  const r = await ctx.post('/api/import', { url: 'https://example.test/playlist' })
  const [item] = (await browserJob(r.data.id)).items
  assert.equal(item.status, 'failed')
  assert.match(item.error, /Playlists aren't supported; import a single video URL/)
  assert.deepEqual(await fs.readdir(importTmpRoot()), [])
  assert.deepEqual((await fs.readdir(ctx.mediaDir)).filter((n) => !before.includes(n) && n !== '.import-tmp'), [])
})

test('browser URL import runs as a job and credits the anonymous user with login off', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const fx = mkdtempSync(path.join(os.tmpdir(), 'mb-fx-'))
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=7', '-pix_fmt', 'yuv420p', path.join(fx, 'one.mp4')])
  const orig = { ...hooks }
  let release
  const gate = new Promise((r) => { release = r })
  hooks.fetchPage = async () => { throw new Error('offline') }
  hooks.fetchInfo = async () => null
  hooks.download = async (url, { outputDir }) => {
    await gate
    if (!url.endsWith('/1')) return { ok: false, error: 'queue filler' }
    const d = path.join(outputDir, 'abc.mp4')
    writeFileSync(d, readFileSync(path.join(fx, 'one.mp4')))
    return { ok: true, filepath: d }
  }
  try {
    assert.equal((await ctx.post('/api/import', { url: 'ftp://x' })).status, 400)
    assert.equal((await ctx.post('/api/import', {})).status, 400)
    assert.equal((await ctx.get('/api/import/jobs/nope')).status, 404)
    const r = await ctx.post('/api/import', { url: 'https://8.8.8.8/v/1' })
    assert.equal(r.status, 202); assert.ok(r.data.id)
    // queue is capped: further jobs are refused (429) rather than piling up
    let last
    for (let i = 2; i <= 10; i++) last = await ctx.post('/api/import', { url: `https://8.8.8.8/v/${i}` })
    assert.equal(last.status, 202)
    assert.equal((await ctx.post('/api/import', { url: 'https://8.8.8.8/v/11' })).status, 429)
    release()
    await browserJob(last.data.id)
    const j = await browserJob(r.data.id)
    assert.equal(j.items[0].status, 'imported', j.items[0].error)
    assert.equal(ctx.db.prepare('SELECT source_url FROM files WHERE id = ?').get(j.items[0].file_id).source_url, 'https://8.8.8.8/v/1')
    const history = await ctx.get(`/api/files/${j.items[0].file_id}/history`)
    assert.deepEqual(history.data.events[0].actor, { user_id: null, label: null })
  } finally { Object.assign(hooks, orig); rmSync(fx, { recursive: true, force: true }) }
})

test('browser LinkedIn short links try the resolved post then fall back to its direct video', async (t) => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const url = 'https://lnkd.in/example'
  const finalUrl = 'https://www.linkedin.com/posts/example-activity-7530619949187248128'
  const video = 'https://media.example/video.mp4'
  t.mock.method(hooks, 'fetchPage', async () => ({ finalUrl: finalUrl + '#comments', html: `<video src="${video}"></video>` }))
  const seen = []
  t.mock.method(hooks, 'download', async (target) => {
    seen.push(target)
    return { ok: false, error: 'Unable to extract video' }
  })
  const downloadPost = hooks.downloadPost
  t.mock.method(hooks, 'downloadPost', (opts) => downloadPost({
    ...opts, fetchImpl: async (target) => {
      seen.push(target.href)
      return new Response('clip', { headers: { 'Content-Type': 'video/mp4' } })
    },
  }))
  const r = await ctx.post('/api/import', { url })
  const [item] = (await browserJob(r.data.id)).items
  assert.deepEqual(seen, [finalUrl, video])
  assert.equal(item.status, 'imported', item.error)
  const file = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(item.file_id)
  assert.equal(file.source_url, url)
  assert.equal(readFileSync(file.filepath, 'utf8'), 'clip')
  assert.equal(file.notes, null)
})

test('a LinkedIn post with several videos asks first, then imports only the chosen ones', async (t) => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const url = 'https://www.linkedin.com/posts/pick-activity-7000000000000000009'
  const video = (n) => `<video src="https://media.example/pick-${n}.mp4"></video>`
  t.mock.method(hooks, 'fetchPage', async () => ({ finalUrl: url, html: `<article data-activity-urn="urn:li:activity:7000000000000000009">${video(1)}${video(2)}</article>` }))
  const downloadPost = hooks.downloadPost
  t.mock.method(hooks, 'downloadPost', (opts) => downloadPost({
    ...opts, fetchImpl: async (target) => new Response('clip ' + target.href, { headers: { 'Content-Type': 'video/mp4' } }),
  }))
  const count = () => ctx.db.prepare('SELECT count(*) n FROM files WHERE source_url = ?').get(url).n

  const [asked] = (await browserJob((await ctx.post('/api/import', { url })).data.id)).items
  assert.equal(asked.error_code, 'multi_video_post')
  assert.deepEqual(asked.media.map((m) => m.n), [1, 2])
  assert.equal(count(), 0)

  assert.equal((await ctx.post('/api/import', { url, media: [] })).status, 400)
  const [picked] = (await browserJob((await ctx.post('/api/import', { url, media: [2] })).data.id)).items
  assert.equal(picked.status, 'imported', picked.error)
  assert.equal(count(), 1)
})

test('browser jobs import a single LinkedIn image and credit the signed-in user in history', async (t) => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const setup = await ctx.post('/api/auth/setup', { username: 'ada', display_name: 'Ada', password: 'correct horse battery' })
  const headers = { Cookie: setup.headers.get('set-cookie').split(';')[0] }
  const url = 'https://www.linkedin.com/posts/ada-activity-1234567890123'
  const post = { '@type': 'SocialMediaPosting', '@id': url, author: { name: 'Poster' }, image: 'https://media.example/image' }
  t.mock.method(hooks, 'fetchPage', async () => ({ finalUrl: url, html: `<script type="application/ld+json">${JSON.stringify(post)}</script>` }))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const downloadPost = hooks.downloadPost
  t.mock.method(hooks, 'downloadPost', (opts) => downloadPost({
    ...opts, fetchImpl: async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }),
  }))
  const r = await ctx.post('/api/import', { url }, headers)
  assert.equal(r.status, 202)
  const job = await browserJob(r.data.id, headers)
  assert.equal(job.webActor, undefined)
  const [item] = job.items
  assert.equal(item.status, 'imported', item.error)
  const file = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(item.file_id)
  assert.equal(file.file_type, 'image')
  assert.equal(file.group_id, null)
  assert.deepEqual(readFileSync(file.filepath), png)
  assert.equal(file.source_url, url)
  assert.equal(file.notes, null)
  assert.equal(file.uploader_name, 'Poster')
  assert.equal(file.uploaded_by, setup.data.user.id)
  const history = await ctx.get(`/api/files/${item.file_id}/history`, headers)
  assert.deepEqual(history.data.events[0].actor, { user_id: setup.data.user.id, label: 'Ada' })
})
