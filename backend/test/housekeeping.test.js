import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'

let ctx
before(async () => { ctx = await startTestServer() })
after(() => ctx.close())

const quiet = { log() {}, error() {} }
const DAY = 24 * 60 * 60 * 1000

test('yt-dlp upgrade runs at most once a day, logs failures and never throws', async () => {
  const { updateYtdlpIfDue } = await import('../src/services/housekeeping.js')
  let runs = 0
  const t0 = Date.now()
  assert.equal(await updateYtdlpIfDue(ctx.db, { run: async () => { runs++ }, now: t0, log: quiet }), 'updated')
  assert.equal(await updateYtdlpIfDue(ctx.db, { run: async () => { runs++ }, now: t0 + DAY - 1000, log: quiet }), 'skipped')
  assert.equal(runs, 1)
  const errors = []
  const failing = async () => { runs++; throw new Error('pip exploded') }
  assert.equal(await updateYtdlpIfDue(ctx.db, { run: failing, now: t0 + DAY, log: { log() {}, error: (m) => errors.push(m) } }), 'failed')
  assert.match(errors[0], /pip exploded/)
  // a failed attempt also waits a day, so a broken network does not retry on every call
  assert.equal(await updateYtdlpIfDue(ctx.db, { run: failing, now: t0 + DAY + 1000, log: quiet }), 'skipped')
  assert.equal(runs, 2)
  assert.equal(await updateYtdlpIfDue(ctx.db, { run: async () => { runs++ }, now: t0 + 2 * DAY + 1, log: quiet }), 'updated')
})
