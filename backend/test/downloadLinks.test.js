import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, utimesSync } from 'fs'
import path from 'path'
import { startTestServer, addFile } from './helpers.js'
import { signDownload, verifyDownload } from '../src/services/downloadLinks.js'

let ctx, H, id
before(async () => {
  ctx = await startTestServer()
  const t = (await ctx.post('/api/tokens', { name: 'dl' })).data
  H = { Authorization: `Bearer ${t.token}` }
  const filepath = path.join(ctx.mediaDir, 'clip.mp4')
  writeFileSync(filepath, '0123456789')
  id = addFile(ctx, 'clip.mp4', { filepath })
  id = typeof id === 'object' ? id.id : id
})
after(() => ctx.close())

test('download-url returns a link that serves the whole file and ranges, no auth header', async () => {
  const r = await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.size_bytes, 10)
  assert.equal(r.data.mime_type, 'video/mp4')
  assert.ok(r.data.url.startsWith(ctx.baseUrl + '/dl/'), r.data.url)
  const full = await fetch(r.data.url)
  assert.equal(full.status, 200)
  assert.equal(await full.text(), '0123456789')
  const part = await fetch(r.data.url, { headers: { Range: 'bytes=2-4' } })
  assert.equal(part.status, 206)
  assert.equal(await part.text(), '234')
})

test('requires a token, rejects bad ttl and unknown files', async () => {
  assert.equal((await ctx.post(`/api/agent/v1/files/${id}/download-url`, {})).status, 401)
  assert.equal((await ctx.post(`/api/agent/v1/files/${id}/download-url`, { ttl_seconds: 5 }, H)).status, 400)
  assert.equal((await ctx.post('/api/agent/v1/files/99999/download-url', {}, H)).status, 404)
})

test('tampered, other-file and expired links are refused', async () => {
  const { data } = await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H)
  const u = new URL(data.url)
  const bad = new URL(u); bad.searchParams.set('sig', 'x'.repeat(43))
  assert.equal((await fetch(bad)).status, 403)
  const longer = new URL(u); longer.searchParams.set('exp', String(Number(u.searchParams.get('exp')) + 9999))
  assert.equal((await fetch(longer)).status, 403)
  assert.equal((await fetch(`${ctx.baseUrl}/dl/${id + 1}/x.mp4?exp=${u.searchParams.get('exp')}&sig=${u.searchParams.get('sig')}`)).status, 403)
  const old = signDownload(ctx.db, id, 60, Date.now() - 3600_000)
  assert.equal(verifyDownload(ctx.db, id, old.exp, old.sig), 'expired')
  assert.equal((await fetch(`${ctx.baseUrl}/dl/${id}/clip.mp4?exp=${old.exp}&sig=${old.sig}`)).status, 410)
})

test('a trashed file no longer downloads', async () => {
  const { data } = await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H)
  ctx.db.prepare('UPDATE files SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(id)
  assert.equal((await fetch(data.url)).status, 404)
  ctx.db.prepare('UPDATE files SET deleted_at = NULL WHERE id = ?').run(id)
})

test('settings API only exposes the allowlist and never the signing key', async () => {
  await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H) // makes sure a key exists
  const secret = ctx.db.prepare("SELECT value FROM secrets WHERE name = 'download_link_secret'").get().value
  assert.equal(ctx.db.prepare("SELECT 1 FROM settings WHERE key = 'download_link_secret'").get(), undefined)
  ctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('style_guide', 'private text')").run()
  const got = await ctx.get('/api/settings')
  assert.deepEqual(Object.keys(got.data).sort(), ['agent_requires_confirmation', 'moments_auto_accept', 'moments_enabled', 'scan_interval', 'signups_enabled', 'signups_require_approval', 'version'])
  assert.ok(!JSON.stringify(got.data).includes(secret))
  const put = await ctx.api('PUT', '/api/settings', { scan_interval: 45, download_link_secret: 'x', style_guide: 'y' })
  assert.equal(put.status, 200)
  assert.ok(!JSON.stringify(put.data).includes(secret))
  assert.equal(put.data.scan_interval, '45')
  assert.equal(ctx.db.prepare("SELECT value FROM settings WHERE key = 'style_guide'").get().value, 'private text')
  assert.equal(ctx.db.prepare("SELECT 1 FROM settings WHERE key = 'download_link_secret'").get(), undefined)
})

test('settings PUT validates everything before writing anything', async () => {
  const r = await ctx.api('PUT', '/api/settings', { scan_interval: 99, signups_enabled: 'yes' })
  assert.equal(r.status, 400)
  assert.notEqual((await ctx.get('/api/settings')).data.scan_interval, '99')
})

test('migration 10 drops a leaked key from settings, invalidating old links', async () => {
  const { default: Database } = await import('better-sqlite3')
  const { applyBaseSchema } = await import('../src/db/schema.js')
  const { runMigrations, migrations } = await import('../src/db/migrations.js')
  const old = new Database(':memory:')
  applyBaseSchema(old)
  for (const m of migrations.filter((x) => x.version <= 9)) old.transaction(() => { m.up(old); old.pragma(`user_version = ${m.version}`) })()
  old.prepare("INSERT INTO settings (key, value) VALUES ('download_link_secret', 'leaked')").run()
  const { createHmac } = await import('crypto')
  const exp = Math.floor(Date.now() / 1000) + 3600
  const stale = { exp, sig: createHmac('sha256', 'leaked').update(`dl:1:${exp}`).digest('base64url') }
  runMigrations(old, { backup: false })
  assert.equal(old.prepare("SELECT 1 FROM settings WHERE key = 'download_link_secret'").get(), undefined)
  assert.equal(verifyDownload(old, 1, stale.exp, stale.sig), 'invalid')
})

const rangeOf = async (url, range) => {
  const r = await fetch(url, { headers: { Range: range } })
  return { status: r.status, text: r.status === 416 ? '' : await r.text(), cr: r.headers.get('content-range') }
}

for (const where of ['/dl link', '/api/files/:id/stream']) {
  test(`range handling on ${where}: suffix, clamped end, 416, ignored junk`, async () => {
    const url = where === '/dl link'
      ? (await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H)).data.url
      : `${ctx.baseUrl}/api/files/${id}/stream`
    assert.deepEqual(await rangeOf(url, 'bytes=-4'), { status: 206, text: '6789', cr: 'bytes 6-9/10' })
    assert.deepEqual(await rangeOf(url, 'bytes=7-'), { status: 206, text: '789', cr: 'bytes 7-9/10' })
    assert.deepEqual(await rangeOf(url, 'bytes=8-999'), { status: 206, text: '89', cr: 'bytes 8-9/10' })
    assert.deepEqual(await rangeOf(url, 'bytes=-999'), { status: 206, text: '0123456789', cr: 'bytes 0-9/10' })
    assert.deepEqual(await rangeOf(url, 'bytes=10-'), { status: 416, text: '', cr: 'bytes */10' })
    assert.deepEqual(await rangeOf(url, 'bytes=5-2'), { status: 416, text: '', cr: 'bytes */10' })
    assert.deepEqual(await rangeOf(url, 'bytes=-0'), { status: 416, text: '', cr: 'bytes */10' })
    assert.equal((await rangeOf(url, 'bytes=0-1,4-5')).status, 200)
    assert.equal((await rangeOf(url, 'items=0-1')).status, 200)
  })
}

test('link host: forwarded headers are ignored without TRUST_PROXY, PUBLIC_URL wins', async () => {
  const { config } = await import('../src/config.js')
  const ask = async (h) => (await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, { ...H, ...h })).data.url
  assert.ok((await ask({ 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'https' })).startsWith(ctx.baseUrl + '/dl/'))
  process.env.TRUST_PROXY = '1'
  assert.ok((await ask({ 'X-Forwarded-Host': 'files.example.com', 'X-Forwarded-Proto': 'https' })).startsWith('https://files.example.com/dl/'))
  assert.ok((await ask({ 'X-Forwarded-Host': 'bad host/x' })).startsWith(ctx.baseUrl + '/dl/'))
  process.env.PUBLIC_URL = 'https://mb.example.org/'
  assert.ok((await ask({ 'X-Forwarded-Host': 'files.example.com' })).startsWith('https://mb.example.org/dl/'))
  delete process.env.PUBLIC_URL; delete process.env.TRUST_PROXY
  assert.equal(config.publicUrl, '')
})

test('no link is issued for a file flagged missing', async () => {
  ctx.db.prepare('UPDATE files SET is_missing = 1 WHERE id = ?').run(id)
  assert.equal((await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H)).status, 404)
  ctx.db.prepare('UPDATE files SET is_missing = 0 WHERE id = ?').run(id)
  assert.equal((await ctx.post(`/api/agent/v1/files/${id}/download-url`, {}, H)).status, 200)
})

test('download links reject replacements before and after scanning', async () => {
  const { runScan } = await import('../src/services/scanner.js')
  const file = addFile(ctx, 'replace.mp4')
  const pathOnDisk = path.join(ctx.mediaDir, 'replace.mp4')
  const issue = () => ctx.post(`/api/agent/v1/files/${file}/download-url`, {}, H)
  utimesSync(pathOnDisk, 100, 100)
  const { url } = (await issue()).data
  writeFileSync(pathOnDisk, 'y')
  utimesSync(pathOnDisk, 200, 200)
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await issue()).status, 409)
  writeFileSync(pathOnDisk, 'longer')
  utimesSync(pathOnDisk, 100, 100)
  assert.equal((await rangeOf(url, 'bytes=0-1')).status, 404)
  await runScan()
  assert.equal((await fetch(url)).status, 403)
  assert.equal(await (await fetch((await issue()).data.url)).text(), 'longer')
})
