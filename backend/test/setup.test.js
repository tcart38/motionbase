import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { setAuthEnabled } from '../src/services/auth.js'

test('concurrent setup creates exactly one admin and session', async (t) => {
  const ctx = await startTestServer()
  t.after(() => ctx.close())
  const results = await Promise.all(['first', 'second'].map((username) =>
    ctx.post('/api/auth/setup', { username, password: 'correct horse battery' })))
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409])
  assert.equal(results.find((r) => r.status === 409).headers.get('set-cookie'), null)
  assert.deepEqual(ctx.db.prepare('SELECT role FROM users').all(), [{ role: 'admin' }])
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1)
  assert.equal((await ctx.get('/api/auth/status')).data.enabled, true)
})

test('TRUST_PROXY limits the client IP to the configured hop count', async () => {
  for (const [value, ip] of [['0', /127\.0\.0\.1$/], ['1x', /127\.0\.0\.1$/], ['true', '192.0.2.3'], ['1', '192.0.2.3'], ['2', '192.0.2.2']]) {
    const ctx = await startTestServer({ TRUST_PROXY: value })
    try {
      setAuthEnabled(ctx.db, true)
      const headers = { 'X-Forwarded-For': '192.0.2.1, 192.0.2.2, 192.0.2.3' }
      const r = await ctx.post('/api/auth/login', { username: 'unknown', password: 'wrong' }, headers)
      assert.equal(r.status, 401)
      const logged = JSON.parse(ctx.db.prepare("SELECT detail_json FROM audit_log WHERE action = 'login_failed'").get().detail_json)
      if (ip instanceof RegExp) assert.match(logged.ip, ip)
      else assert.equal(logged.ip, ip)
    } finally {
      await ctx.close()
    }
  }
})
