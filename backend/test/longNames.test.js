import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import { copyFileSync, existsSync, writeFileSync } from 'fs'
import path from 'path'
import { startTestServer, hasFfmpeg } from './helpers.js'

let ctx, H, fx
const A = '/api/agent/v1'
const bytes = (s) => Buffer.byteLength(s)

before(async () => {
  ctx = await startTestServer()
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'long' })).data.token}` }
  fx = path.join(ctx.dataDir, 'fx'); spawnSync('mkdir', ['-p', fx])
  if (hasFfmpeg) spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=2', '-pix_fmt', 'yuv420p', path.join(fx, 'v.mp4')])
})
after(() => ctx.close())

const LONG_TITLE = `${'Big news 🚀🔥 — we are launching ünïcödé 日本語のタイトル '.repeat(12)} | Zapier | 50 comments`
const ID = '7533596377273049090'

async function waitJob(id) {
  for (let i = 0; i < 300; i++) { const j = (await ctx.get(`${A}/import/jobs/${id}`, H)).data; if (j.done) return j; await new Promise((r) => setTimeout(r, 100)) }
  assert.fail('job did not finish')
}

test('filename helpers are byte-safe', async () => {
  const { safeFilenameStem, libraryFilename } = await import('../src/services/importJobs.js')
  assert.ok(LONG_TITLE.length > 600)
  const n = libraryFilename(ID, LONG_TITLE, '.mp4')
  assert.ok(bytes(n) <= 125, String(bytes(n)))
  assert.ok(n.startsWith(`[${ID}] `) && n.endsWith('.mp4'))
  assert.ok(!n.includes('�'))
  assert.equal(Buffer.from(n, 'utf8').toString('utf8'), n) // valid UTF-8, no half characters
  // every possible cut point inside multi-byte text stays valid and within the limit
  for (const ch of ['é', '日', '🚀']) for (let k = 100; k < 140; k++) {
    const s = safeFilenameStem('a'.repeat(k) + ch.repeat(10), 120)
    assert.ok(bytes(s) <= 120 && !s.includes('�') && Buffer.from(s, 'utf8').toString('utf8') === s)
  }
  assert.equal(libraryFilename('1', 'a/b\\c\x00d\ne', '.mp4'), '[1] a b c d e.mp4')
  assert.equal(libraryFilename('1', '...hidden. ', '.mp4'), '[1] hidden.mp4')
  assert.equal(libraryFilename('', '', '.mp4'), 'video.mp4')
})

test('yt-dlp writes short names and keeps metadata next to the download', async () => {
  const { buildYtdlpArgs } = await import('../src/routes/import.js')
  const a = buildYtdlpArgs('https://x.test/v', { outputDir: '/tmp/o', shortNames: true, infoDir: '/tmp/o' })
  assert.ok(a.includes('/tmp/o/%(id).100B.%(ext)s') && !a.join(' ').includes('%(title)'))
  assert.ok(a.includes('infojson:/tmp/o/%(id).100B') && a.includes('--trim-filenames'))
  assert.ok(buildYtdlpArgs('https://x.test/v').join(' ').includes('%(title)s')) // the web UI import is unchanged
})

test('long titles import with a short, valid file name and metadata from yt-dlp', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { hooks } = await import('../src/services/importJobs.js')
  const orig = { download: hooks.download, fetchInfo: hooks.fetchInfo, fetchPage: hooks.fetchPage, downloadPost: hooks.downloadPost }
  const realFetch = globalThis.fetch // enrichLinkedIn() reads the live post page with global fetch; block it
  globalThis.fetch = async (u, ...a) => { if (String(u).startsWith(ctx.baseUrl)) return realFetch(u, ...a); throw new Error('offline') }
  const URL1 = `https://www.linkedin.com/feed/update/urn:li:activity:${ID}/`
  // every network path is stubbed so the test never leaves the machine
  hooks.fetchPage = async () => { throw new Error('offline') }
  hooks.fetchInfo = async () => { throw new Error('offline') }
  hooks.downloadPost = async () => { throw new Error('offline') }
  hooks.download = async (url, { outputDir }) => {
    // what the real downloader does now: short names, metadata json beside the video
    copyFileSync(path.join(fx, 'v.mp4'), path.join(outputDir, `${ID}.mp4`))
    writeFileSync(path.join(outputDir, `${ID}.info.json`), JSON.stringify({ id: ID, title: LONG_TITLE, uploader: 'Zapier', description: 'The caption text', webpage_url: URL1, extractor_key: 'Generic' }))
    return { ok: true, filepath: path.join(outputDir, `${ID}.mp4`) }
  }
  try {
    // dry run reports the final name and the metadata that would be stored
    let j = await waitJob((await ctx.post(`${A}/import/urls`, { urls: [URL1], dry_run: true }, H)).data.id)
    let it = j.items[0]
    assert.equal(it.status, 'would_import', it.error)
    assert.ok(bytes(it.final_filename) < 255 && it.final_filename.startsWith(`[${ID}] `))
    assert.deepEqual(it.details, { uploader: 'Zapier', description: 'The caption text', source_post_id: ID, source_url: URL1 })

    // real import: URL only -> uploader, description, post id come from yt-dlp
    j = await waitJob((await ctx.post(`${A}/import/urls`, { urls: [URL1] }, H)).data.id)
    it = j.items[0]
    assert.equal(it.status, 'imported', it.error)
    let row = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(it.file_id)
    assert.ok(bytes(row.filename) < 255 && bytes(row.filename) <= 125)
    assert.ok(existsSync(row.filepath) && path.dirname(row.filepath) === ctx.mediaDir)
    assert.equal(row.uploader_name, 'Zapier'); assert.equal(row.description, 'The caption text')
    assert.equal(row.source_post_id, ID); assert.equal(row.source_url, URL1)
    assert.match(row.notes, /Author: Zapier/) // the notes import still finds the file by its [id] prefix

    // a second copy (import_anyway) gets a suffix instead of colliding; explicit values beat the metadata
    j = await waitJob((await ctx.post(`${A}/import/urls`, { items: [{ url: URL1, uploader: 'Explicit Name' }], on_duplicate: 'import_anyway' }, H)).data.id)
    it = j.items[0]
    assert.equal(it.status, 'imported', it.error)
    const row2 = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(it.file_id)
    assert.notEqual(row2.filepath, row.filepath)
    assert.ok(bytes(row2.filename) < 255 && existsSync(row2.filepath))
    assert.equal(row2.uploader_name, 'Explicit Name'); assert.equal(row2.description, 'The caption text')

    // enrich on an exact duplicate reads the metadata without downloading anything
    ctx.db.prepare('UPDATE files SET uploader_name = NULL, description = NULL, source_post_id = NULL WHERE id = ?').run(row.id)
    ctx.db.prepare('UPDATE files SET source_url = NULL WHERE id = ?').run(row2.id)
    let downloads = 0
    const dl = hooks.download
    hooks.download = async (...a) => { downloads++; return dl(...a) }
    hooks.fetchInfo = async () => ({ id: ID, title: LONG_TITLE, uploader: 'Zapier', description: 'The caption text' })
    j = await waitJob((await ctx.post(`${A}/import/urls`, { items: [{ url: URL1, description: 'Mine' }], on_duplicate: 'enrich', dry_run: true }, H)).data.id)
    it = j.items[0]
    assert.equal(it.status, 'duplicate'); assert.equal(it.duplicate_of, row.id)
    assert.deepEqual(it.enrich_fields.sort(), ['description', 'source_post_id', 'uploader'])
    assert.equal(downloads, 0)
    j = await waitJob((await ctx.post(`${A}/import/urls`, { items: [{ url: URL1, description: 'Mine' }], on_duplicate: 'enrich' }, H)).data.id)
    const e = ctx.db.prepare('SELECT uploader_name, description, source_post_id FROM files WHERE id = ?').get(row.id)
    assert.deepEqual({ ...e }, { uploader_name: 'Zapier', description: 'Mine', source_post_id: ID })
  } finally { Object.assign(hooks, orig); globalThis.fetch = realFetch }
})
