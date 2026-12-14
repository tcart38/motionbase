import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'fs'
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
