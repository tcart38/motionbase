import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer, addFile } from './helpers.js'

let ctx
before(async () => {
  ctx = await startTestServer()
  // many ties: identical timestamps, identical durations, NULL durations, duplicate names
  for (let i = 0; i < 40; i++) {
    addFile(ctx, `clip-${i % 7}-${i}.mp4`, { filename: `same-${i % 5}.mp4`, filepath: undefined, duration: i % 4 === 0 ? null : (i % 3), date_added: `2026-01-0${1 + (i % 2)} 10:00:00` })
  }
})
after(() => ctx.close())

const ids = (rs) => rs.map((f) => f.id)

async function walk(qs, limit) {
  const out = []
  let cursor
  for (let guard = 0; guard < 100; guard++) {
    const r = (await ctx.get(`/api/files?keyset=1&limit=${limit}&${qs}${cursor ? `&cursor=${cursor}` : ''}`)).data
    out.push(...ids(r.files))
    if (!r.next_cursor) return out
    cursor = r.next_cursor
  }
  throw new Error('cursor never ended')
}

for (const sort of ['date_added', 'filename', 'duration']) {
  for (const order of ['asc', 'desc']) {
    test(`keyset pages equal the full ordering: ${sort} ${order}`, async () => {
      const all = ids((await ctx.get(`/api/files?sort=${sort}&order=${order}&limit=500`)).data.files)
      assert.equal(all.length, 40)
      for (const limit of [1, 7, 13, 40]) assert.deepEqual(await walk(`sort=${sort}&order=${order}`, limit), all, `limit ${limit}`)
    })
  }
}

test('offset pages no longer repeat or skip rows on ties', async () => {
  const seen = []
  for (let p = 1; p <= 4; p++) seen.push(...ids((await ctx.get(`/api/files?sort=duration&order=asc&limit=10&page=${p}`)).data.files))
  assert.equal(new Set(seen).size, 40)
})

test('a file arriving between pages is neither skipped nor repeated', async () => {
  const first = (await ctx.get('/api/files?keyset=1&limit=10')).data
  assert.equal(first.total, 40)
  addFile(ctx, 'late.mp4', { date_added: '2030-01-01 00:00:00' }) // sorts before everything (newest first)
  const rest = []
  let cursor = first.next_cursor
  while (cursor) { const r = (await ctx.get(`/api/files?keyset=1&limit=10&cursor=${cursor}`)).data; rest.push(...ids(r.files)); cursor = r.next_cursor }
  const all = [...ids(first.files), ...rest]
  assert.equal(new Set(all).size, all.length)
  assert.equal(all.length, 40)
})

test('next walks the whole ordering once and wraps, including NULL durations', async () => {
  for (const [sort, order] of [['duration', 'asc'], ['duration', 'desc'], ['filename', 'asc'], ['uploader', 'desc']]) {
    const all = ids((await ctx.get(`/api/files?sort=${sort}&order=${order}&limit=500`)).data.files)
    let cur = all[0]
    const visited = [cur]
    for (let i = 1; i < all.length; i++) { cur = (await ctx.get(`/api/files/${cur}/next?sort=${sort}&order=${order}`)).data.nextId; visited.push(cur) }
    assert.deepEqual(visited, all, `${sort} ${order}`)
    assert.equal((await ctx.get(`/api/files/${cur}/next?sort=${sort}&order=${order}`)).data.nextId, all[0], 'wraps')
  }
})

test('next from a file that left the filter lands on its neighbour', async () => {
  const favs = ids((await ctx.get('/api/files?limit=500')).data.files).slice(0, 6)
  for (const id of [favs[1], favs[4]]) ctx.db.prepare('UPDATE files SET is_favorite = 1 WHERE id = ?').run(id)
  // favs[2] is not a favourite, sits between the two
  const r = (await ctx.get(`/api/files/${favs[2]}/next?favorites=1`)).data
  assert.equal(r.nextId, favs[4])
})

test('uploader sort pages deterministically with mixed-case names and unknown uploaders', async () => {
  const mk = (u, n) => ctx.db.prepare("INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, 'x')").run(u, n).lastInsertRowid
  const [a, b] = [mk('u1', 'alice'), mk('u2', 'Bob')]
  ids((await ctx.get('/api/files?limit=12')).data.files).forEach((id, i) => ctx.db.prepare('UPDATE files SET uploaded_by = ? WHERE id = ?').run([a, b, a, b, null][i % 5] ?? null, id))
  for (const order of ['asc', 'desc']) {
    const all = ids((await ctx.get(`/api/files?sort=uploader&order=${order}&limit=500`)).data.files)
    for (const limit of [1, 5, 9]) assert.deepEqual(await walk(`sort=uploader&order=${order}`, limit), all)
  }
})

test('bad cursor is rejected', async () => {
  assert.equal((await ctx.get('/api/files?keyset=1&cursor=zzz')).status, 400)
})

test('collapse skips ranking without groups and ranks only matching group members', async () => {
  const { collapsedSource } = await import('../src/services/fileQuery.js')
  const source = () => collapsedSource(ctx.db, 'f.id > 1')
  assert.equal(source(), null)
  assert.deepEqual(await walk('collapse=1', 7), await walk('', 7))
  const group = await ctx.post('/api/groups', { file_ids: [1, 2, 3] })
  assert.equal(group.status, 201)
  assert.deepEqual(ctx.db.prepare(`${source().with} SELECT id FROM ranked ORDER BY rn`).all(), [{ id: 2 }, { id: 3 }])
  assert.deepEqual(await walk('collapse=1', 7), (await walk('', 7)).filter((id) => ![2, 3].includes(id)))
})
