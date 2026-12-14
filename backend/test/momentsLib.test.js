import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatMs, parseTime, clampRange, readRangeParams, withoutRange, checkTimes } from '../../frontend/src/lib/moments.js'

test('formatMs and parseTime round trip', () => {
  for (const ms of [0, 999, 18230, 59999, 60000, 3723450]) assert.equal(parseTime(formatMs(ms)), ms)
  assert.equal(formatMs(18230), '0:18.230')
  assert.equal(formatMs(3723450), '1:02:03.450')
  assert.equal(parseTime('18.5'), 18500)
  assert.equal(parseTime('1:05'), 65000)
  for (const bad of ['', 'abc', '1:75', '1.2345', '-3', '1::2']) assert.equal(parseTime(bad), null, bad)
})

test('clampRange keeps links inside the clip', () => {
  assert.deepEqual(clampRange(18230, 19170, 30000), { start: 18230, end: 19170 })
  assert.deepEqual(clampRange(18230, 99999, 30000), { start: 18230, end: 30000 })
  assert.deepEqual(clampRange(99999, 120000, 30000), { start: 29999, end: null })
  assert.deepEqual(clampRange(5000, 4000, 30000), { start: 5000, end: null })
  assert.deepEqual(clampRange(-5, 100, 30000), { start: 0, end: 100 })
  assert.equal(clampRange('x', 100, 30000), null)
  assert.equal(clampRange(1, 2, 0), null)
})

test('range params are read strictly and stripped for navigation', () => {
  const p = new URLSearchParams('favorites=1&start_ms=18230&end_ms=19170')
  assert.deepEqual(readRangeParams(p), { start: 18230, end: 19170 })
  assert.equal(readRangeParams(new URLSearchParams('start_ms=-1')), null)
  assert.equal(readRangeParams(new URLSearchParams('start_ms=1e3')), null)
  assert.deepEqual(readRangeParams(new URLSearchParams('start_ms=5')), { start: 5, end: null })
  assert.equal(withoutRange(p).toString(), 'favorites=1')
})

test('checkTimes validates typed times', () => {
  assert.deepEqual(checkTimes('0:01', '0:02.5', 10000), { start: 1000, end: 2500 })
  assert.ok(checkTimes('x', '1', 10000).error)
  assert.ok(checkTimes('2', '1', 10000).error)
  assert.ok(checkTimes('1', '11', 10000).error)
})
