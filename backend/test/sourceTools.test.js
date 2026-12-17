import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import { copyFileSync, existsSync, readdirSync } from 'fs'
import path from 'path'
import { startTestServer, addFile, hasFfmpeg } from './helpers.js'

let ctx, H, fx
const A = '/api/agent/v1'

const ff = (...args) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status, 0)

before(async () => {
  ctx = await startTestServer()
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'src' })).data.token}` }
  if (hasFfmpeg) {
    fx = path.join(ctx.dataDir, 'fixtures')
    spawnSync('mkdir', ['-p', fx])
    ff('-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=6', '-pix_fmt', 'yuv420p', path.join(fx, 'a.mp4'))
    ff('-i', path.join(fx, 'a.mp4'), '-vf', 'scale=160:90', '-b:v', '80k', path.join(fx, 'a_small.mp4')) // same footage, re-encoded
    ff('-f', 'lavfi', '-i', 'mandelbrot=size=320x180:rate=10', '-t', '6', '-pix_fmt', 'yuv420p', path.join(fx, 'b.mp4')) // different footage
    ff('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=6', '-pix_fmt', 'yuv420p', path.join(fx, 'c.mp4')) // more different footage
  }
})
after(() => ctx.close())

async function waitJob(id) {
  for (let i = 0; i < 300; i++) {
    const j = (await ctx.get(`${A}/import/jobs/${id}`, H)).data
    if (j.done) return j
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail('job did not finish')
}

// ---- update_files: source fields ------------------------------------------------------------------

test('update sets, validates, clears and reverts source fields (dry run first)', async () => {
  const id = addFile(ctx, 'src1.mp4')
  const change = { uploader: 'Ada Lovelace', upload_source: 'import', source_url: 'https://www.linkedin.com/posts/x-123', description: 'A caption', source_post_id: '7001' }

  let r = await ctx.post(`${A}/files/bulk`, { updates: [{ file_id: id, ...change }], dry_run: true }, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.results[0].changed, true)
  assert.equal(ctx.db.prepare('SELECT uploader_name FROM files WHERE id = ?').get(id).uploader_name, null)

  r = await ctx.post(`${A}/files/bulk`, { updates: [{ file_id: id, ...change }] }, H)
  assert.equal(r.status, 200)
  assert.ok(r.data.activity_id)
  let f = (await ctx.get(`${A}/files/${id}`, H)).data
  assert.equal(f.uploader, 'Ada Lovelace')
  assert.equal(f.upload_source, 'import')
  assert.equal(f.source_url, change.source_url)
  assert.equal(f.description, 'A caption')
  assert.equal(f.source_post_id, '7001')

  // history event
  const hist = (await ctx.get(`/api/files/${id}/history`)).data
  assert.ok(hist.events.some((e) => e.action === 'source_changed' && e.detail.uploader_name.to === 'Ada Lovelace'))

  // validation: nothing applied
  r = await ctx.post(`${A}/files/bulk`, { updates: [{ file_id: id, source_url: 'ftp://nope', upload_source: 'robot', uploader: 5 }] }, H)
  assert.equal(r.status, 422)
  assert.equal(r.data.errors[0].errors.length, 3)

  // numbers are accepted for source_post_id; "" and null clear
  r = await ctx.patch(`${A}/files/${id}`, { source_post_id: 8002, description: null, uploader: '' }, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.file.source_post_id, '8002')
  assert.equal(r.data.file.description, null)
  assert.equal(r.data.file.uploader, null)

  // the first change can be undone from the activity log
  const rev = await ctx.post(`/api/activity/${r.data.activity_id}/revert`)
  assert.equal(rev.status, 200)
  f = (await ctx.get(`${A}/files/${id}`, H)).data
  assert.equal(f.uploader, 'Ada Lovelace')
  assert.equal(f.description, 'A caption')
  assert.equal(f.source_post_id, '7001')
})

test('uploader name overrides the account name in the file object but keeps it as uploader_account', async () => {
  const user = ctx.db.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('u1', 'Uma', 'x')").run().lastInsertRowid
  const id = addFile(ctx, 'src2.mp4', { uploaded_by: Number(user) })
  assert.equal((await ctx.get(`${A}/files/${id}`, H)).data.uploader, 'Uma')
  await ctx.patch(`${A}/files/${id}`, { uploader: 'Grace Hopper' }, H)
  const f = (await ctx.get(`${A}/files/${id}`, H)).data
  assert.equal(f.uploader, 'Grace Hopper')
  assert.equal(f.uploader_account, 'Uma')
})

// ---- list_files ---------------------------------------------------------------------------------------

test('list: fields, compact, filters, page_size, csv', async () => {
  const a = addFile(ctx, 'lst-a.mp4', { duration: 5, source_url: 'https://x.test/a', uploader_name: 'Ada Lovelace' })
  const b = addFile(ctx, 'lst-b.mp4', { duration: 30, source_post_id: 'p1', uploader_name: 'Bob' })
  const c = addFile(ctx, 'lst-c.mp4', { duration: 60, notes: '=HYPERLINK("http://evil")' })
  const ids = (r) => r.data.files.map((f) => f.id)

  let r = await ctx.get(`${A}/files?search=lst-&has_source=true`, H)
  assert.deepEqual(ids(r).sort(), [a, b].sort())
  r = await ctx.get(`${A}/files?search=lst-&has_source=false`, H)
  assert.deepEqual(ids(r), [c])
  r = await ctx.get(`${A}/files?search=lst-&uploader=ada`, H)
  assert.deepEqual(ids(r), [a])
  r = await ctx.get(`${A}/files?search=lst-&uploader=none`, H)
  assert.deepEqual(ids(r), [c])
  r = await ctx.get(`${A}/files?search=lst-&duration_min=10&duration_max=40`, H)
  assert.deepEqual(ids(r), [b])
  r = await ctx.get(`${A}/files?source_post_id=p1`, H)
  assert.deepEqual(ids(r), [b])
  assert.equal((await ctx.get(`${A}/files?duration_min=abc`, H)).status, 400)

  r = await ctx.get(`${A}/files?search=lst-a&fields=filename,uploader`, H)
  assert.deepEqual(Object.keys(r.data.files[0]).sort(), ['filename', 'id', 'uploader'])
  assert.equal((await ctx.get(`${A}/files?fields=nope`, H)).status, 400)

  r = await ctx.get(`${A}/files?search=lst-a&compact=1&fields=id,filename,duration,uploader`, H)
  assert.deepEqual(r.data.lines, [`${a} | lst-a.mp4 | 5 | Ada Lovelace`])
  assert.equal(r.data.total, 1)

  // page sizes beyond the old 200 cap, paginated by cursor
  for (let i = 0; i < 205; i++) addFile(ctx, `bulk-${i}.mp4`)
  r = await ctx.get(`${A}/files?search=bulk-&page_size=1000&fields=id`, H)
  assert.equal(r.data.files.length, 205)
  assert.equal(r.data.next_cursor, null)
  r = await ctx.get(`${A}/files?search=bulk-&page_size=1000&limit=5&fields=id`, H)
  assert.equal(r.data.files.length, 205) // page_size wins over limit
  r = await ctx.get(`${A}/files?search=bulk-&limit=300&fields=id`, H)
  assert.equal(r.data.files.length, 205)
  r = await ctx.get(`${A}/files?search=bulk-&limit=100&compact=1`, H)
  assert.equal(r.data.lines.length, 100)
  assert.ok(r.data.next_cursor)

  // CSV
  r = await ctx.get(`${A}/files?search=lst-&export=csv&fields=id,filename,uploader,notes`, H)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type'), /text\/csv/)
  assert.equal(r.headers.get('x-total-count'), '3')
  assert.equal(r.headers.get('x-next-cursor'), '')
  const lines = r.data.toString().trim().split('\r\n')
  assert.equal(lines[0], 'id,filename,uploader,notes')
  assert.equal(lines.length, 4)
  assert.ok(lines.some((l) => l.endsWith(`,"'=HYPERLINK(""http://evil"")"`)), lines.join('\n')) // formula-injection guard
  assert.equal((await ctx.get(`${A}/files?export=xml`, H)).status, 400)
})

// ---- fingerprints, duplicates, match ----------------------------------------------------------------------

test('find_duplicates groups the same footage and match_candidates ranks neighbours', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const reg = (name, extra = {}) => {
    const dest = path.join(ctx.mediaDir, name)
    copyFileSync(path.join(fx, name), dest)
    return addFile(ctx, name, { filepath: dest, duration: 6, width: 320, height: 180, file_size: 1, ...extra })
  }
  const a = reg('a.mp4'), small = reg('a_small.mp4'), b = reg('b.mp4')
  ctx.db.prepare('UPDATE files SET file_size = (SELECT 100 + id) WHERE id IN (?,?,?)').run(a, small, b)

  // only compute one fingerprint per call: the response says how much is left
  let r = await ctx.get(`${A}/duplicates?max_compute=1`, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.complete, false)
  r = await ctx.get(`${A}/duplicates?max_compute=500`, H)
  assert.equal(r.data.complete, true)
  assert.equal(r.data.groups.length, 1)
  const g = r.data.groups[0]
  assert.deepEqual(g.files.map((f) => f.file_id).sort(), [a, small].sort())
  assert.ok(g.min_similarity >= 0.97)
  assert.ok([a, small].includes(g.suggested_keeper))
  assert.ok(ctx.db.prepare('SELECT fingerprint FROM files WHERE id = ?').get(a).fingerprint.length === 80) // cached
  assert.equal((await ctx.get(`${A}/duplicates?min_similarity=2`, H)).status, 400)

  // match by library file
  r = await ctx.post(`${A}/match`, { file_id: a }, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.matches[0].file_id, small)
  assert.ok(r.data.matches[0].similarity > 0.97)
  assert.equal(r.data.likely_duplicate, small)
  const other = r.data.matches.find((m) => m.file_id === b)
  assert.ok(other && other.similarity < 0.6)
  assert.ok(!r.data.matches.some((m) => m.file_id === a))

  // match by a file on the server (inside MEDIA_DIR) and by a URL
  r = await ctx.post(`${A}/match`, { path: path.join(fx, 'a.mp4') }, H)
  assert.equal(r.status, 403) // outside the allowed folders
  r = await ctx.post(`${A}/match`, { path: path.join(ctx.mediaDir, 'a_small.mp4'), min_similarity: 0.9 }, H)
  assert.deepEqual(r.data.matches.map((m) => m.file_id).sort(), [a, small].sort())

  const { hooks } = await import('../src/services/import/importJobs.js')
  const orig = hooks.download
  hooks.download = async (url, { outputDir }) => { copyFileSync(path.join(fx, 'a.mp4'), path.join(outputDir, '[x] clip.mp4')); return { ok: true, filepath: path.join(outputDir, '[x] clip.mp4') } }
  try {
    r = await ctx.post(`${A}/match`, { url: 'https://example.test/v' }, H)
    assert.equal(r.status, 200)
    assert.equal(r.data.source.url, 'https://example.test/v')
    assert.equal(r.data.matches[0].similarity > 0.97, true)
    assert.ok(!existsSync(path.join(ctx.mediaDir, '.import-tmp')) || readdirSync(path.join(ctx.mediaDir, '.import-tmp')).length === 0)
  } finally { hooks.download = orig }

  assert.equal((await ctx.post(`${A}/match`, {}, H)).status, 400)
  assert.equal((await ctx.post(`${A}/match`, { url: 'ftp://x' }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/match`, { file_id: a, url: 'http://x' }, H)).status, 400)
})

// ---- import_urls ---------------------------------------------------------------------------------------------

test('import_urls: input validation', async () => {
  assert.equal((await ctx.post(`${A}/import/urls`, {}, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/urls`, { items: [{ uploader: 'x' }] }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/urls`, { items: [{ url: 'http://x', color: 'red' }] }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/urls`, { urls: ['http://x'], on_duplicate: 'maybe' }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/urls`, { urls: ['http://x'], dry_run: 'yes' }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/import/urls`, { urls: ['http://x'], min_similarity: 0.1 }, H)).status, 400)
})

test('import_urls: per-item metadata, dry run, content duplicates and on_duplicate', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const origDl = hooks.download, origPage = hooks.fetchPage, origPost = hooks.downloadPost
  hooks.downloadPost = async () => Object.assign([{ filename: 'a.mp4', n: 1 }, { filename: 'b.mp4', n: 2 }], { failed: 0 })
  const map = { 'https://v.test/new': 'c.mp4', 'https://v.test/again': 'a_small.mp4', 'https://v.test/other': 'a.mp4' }
  hooks.download = async (url, { outputDir }) => {
    const name = map[url]
    if (!name) return { ok: false, error: 'ERROR: Unsupported URL' }
    const dest = path.join(outputDir, `[${path.basename(url)}] ${name}`)
    copyFileSync(path.join(fx, name), dest)
    return { ok: true, filepath: dest }
  }
  hooks.fetchPage = async (url) => {
    if (url.includes('multi')) {
      const v = (n) => `<video data-sources="[{&quot;src&quot;:&quot;https://m.test/${n}.mp4&quot;,&quot;type&quot;:&quot;video/mp4&quot;}]"></video>`
      return { finalUrl: url, html: '<article data-activity-urn="urn:li:activity:1">' + v(1) + v(2) + '</article>' }
    }
    throw new Error('offline')
  }
  try {
    // the library already holds a.mp4 and a_small.mp4 (from the previous test) and nothing is registered with these URLs
    const existing = ctx.db.prepare("SELECT id FROM files WHERE filename = 'a_small.mp4'").get().id
    const aId = ctx.db.prepare("SELECT id FROM files WHERE filename = 'a.mp4'").get().id

    // dry run: nothing is imported, but duplicates are found by content
    const before = ctx.db.prepare('SELECT COUNT(*) n FROM files').get().n
    let j = await waitJob((await ctx.post(`${A}/import/urls`, { dry_run: true, items: [
      { url: 'https://v.test/new', uploader: 'Ada' }, { url: 'https://v.test/again' }, { url: 'https://v.test/gone' },
    ] }, H)).data.id)
    assert.equal(j.dry_run, true)
    const byUrl = Object.fromEntries(j.items.map((i) => [i.input, i]))
    assert.equal(byUrl['https://v.test/new'].status, 'would_import')
    assert.equal(byUrl['https://v.test/again'].status, 'duplicate')
    assert.equal(byUrl['https://v.test/again'].duplicate_of, existing)
    assert.equal(byUrl['https://v.test/again'].duplicate_basis, 'content')
    assert.ok(byUrl['https://v.test/again'].similarity > 0.97)
    assert.equal(byUrl['https://v.test/again'].would, 'skip')
    assert.equal(byUrl['https://v.test/gone'].status, 'failed')
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM files').get().n, before)
    assert.ok(!existsSync(path.join(ctx.mediaDir, 'b.mp4.x')))

    // real run: new video imported with the per-item details, duplicate skipped (nothing downloaded into the library)
    j = await waitJob((await ctx.post(`${A}/import/urls`, { items: [
      { url: 'https://v.test/new', uploader: 'Ada Lovelace', description: 'Caption!', source_post_id: 123456 },
      { url: 'https://v.test/again', uploader: 'Ada Lovelace' },
    ] }, H)).data.id)
    const imp = j.items.find((i) => i.status === 'imported')
    assert.ok(imp)
    const row = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(imp.file_id)
    assert.equal(row.uploader_name, 'Ada Lovelace')
    assert.equal(row.description, 'Caption!')
    assert.equal(row.source_post_id, '123456')
    assert.equal(row.source_url, 'https://v.test/new')
    assert.equal(row.upload_source, 'import')
    assert.equal(row.fingerprint.length, 80)
    assert.equal(path.dirname(row.filepath), ctx.mediaDir)
    const dup = j.items.find((i) => i.status === 'duplicate')
    assert.equal(dup.duplicate_of, existing)
    assert.equal(ctx.db.prepare("SELECT uploader_name FROM files WHERE id = ?").get(existing).uploader_name, null) // skip: untouched
    assert.deepEqual(readdirSync(path.join(ctx.mediaDir, '.import-tmp')), []) // scratch space cleaned

    // the same post id is now a duplicate even for a different URL, without downloading
    j = (await ctx.post(`${A}/import/urls`, { items: [{ url: 'https://v.test/never-downloaded', source_post_id: '123456' }] }, H)).data
    assert.equal(j.items[0].status, 'duplicate')
    assert.equal(j.items[0].duplicate_basis, 'source_post_id')
    assert.equal(j.items[0].duplicate_of, imp.file_id)

    // enrich: fills the existing file's empty fields (and never overwrites), logged for undo
    j = await waitJob((await ctx.post(`${A}/import/urls`, { on_duplicate: 'enrich', items: [
      { url: 'https://v.test/again', uploader: 'Ada Lovelace', description: 'From LinkedIn', source_post_id: '999' },
    ] }, H)).data.id)
    assert.equal(j.items[0].status, 'duplicate')
    assert.deepEqual(j.items[0].enrich_fields.sort(), ['description', 'source_post_id', 'source_url', 'uploader'])
    assert.ok(j.items[0].activity_id)
    let e = ctx.db.prepare('SELECT uploader_name, description, source_post_id, source_url FROM files WHERE id = ?').get(existing)
    assert.deepEqual({ ...e }, { uploader_name: 'Ada Lovelace', description: 'From LinkedIn', source_post_id: '999', source_url: 'https://v.test/again' })
    j = await waitJob((await ctx.post(`${A}/import/urls`, { on_duplicate: 'enrich', items: [{ url: 'https://v.test/again', uploader: 'Someone Else' }] }, H)).data.id)
    assert.deepEqual(j.items[0].enrich_fields, []) // nothing empty left to fill, and nothing is overwritten
    assert.equal(ctx.db.prepare('SELECT uploader_name FROM files WHERE id = ?').get(existing).uploader_name, 'Ada Lovelace')

    // import_anyway skips the duplicate checks and adds a second copy
    const n = ctx.db.prepare('SELECT COUNT(*) n FROM files').get().n
    j = await waitJob((await ctx.post(`${A}/import/urls`, { on_duplicate: 'import_anyway', urls: ['https://v.test/other'] }, H)).data.id)
    assert.equal(j.items[0].status, 'imported')
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM files').get().n, n + 1)
    assert.notEqual(j.items[0].file_id, aId)

    // multi-video LinkedIn posts fail per item with a clear code, other items still go on
    j = await waitJob((await ctx.post(`${A}/import/urls`, { dry_run: true, urls: ['https://www.linkedin.com/posts/multi-1', 'https://v.test/new'] }, H)).data.id)
    const multi = j.items.find((i) => i.input.includes('multi'))
    assert.equal(multi.status, 'failed')
    assert.equal(multi.error_code, 'multi_video_post')
    assert.equal(multi.media_count, 2)
    assert.match(multi.error, /2 videos/)
    assert.notEqual(j.items.find((i) => i.input === 'https://v.test/new').status, 'failed')
  } finally { hooks.download = origDl; hooks.fetchPage = origPage; hooks.downloadPost = origPost }
})

test('/match with a url: a client disconnect cancels the download and the shared import cap applies', async () => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const orig = hooks.download
  let started = 0, cancelled = 0
  hooks.download = (url, { signal }) => new Promise((resolve) => {
    started++
    signal.addEventListener('abort', () => { cancelled++; resolve({ ok: false, error: 'Import cancelled' }) }, { once: true })
  })
  const waitFor = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(fn()) }
  const controllers = []
  try {
    const pending = Array.from({ length: 10 }, (_, i) => {
      const ac = new AbortController(); controllers.push(ac)
      return fetch(`${ctx.baseUrl}${A}/match`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `https://example.test/${i}` }), signal: ac.signal }).catch(() => null)
    })
    await waitFor(() => started === 10)
    // the cap (10 active imports) is full: the next one is refused without starting a download
    assert.equal((await ctx.post(`${A}/match`, { url: 'https://example.test/11' }, H)).status, 429)
    assert.equal(started, 10)
    controllers.forEach((ac) => ac.abort())
    await waitFor(() => cancelled === 10)
    await Promise.all(pending)
    // slots are released again
    let r
    hooks.download = async () => ({ ok: false, error: 'nope' })
    for (let i = 0; i < 50; i++) { r = await ctx.post(`${A}/match`, { url: 'https://example.test/again' }, H); if (r.status !== 429) break; await new Promise((x) => setTimeout(x, 20)) }
    assert.equal(r.status, 422)
  } finally { hooks.download = orig }
})
