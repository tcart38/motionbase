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
