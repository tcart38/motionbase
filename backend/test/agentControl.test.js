import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import { copyFileSync, existsSync, writeFileSync, readFileSync, unlinkSync } from 'fs'
import path from 'path'
import { startTestServer, addFile, hasFfmpeg } from './helpers.js'

let ctx, H, H2
const A = '/api/agent/v1'

before(async () => {
  ctx = await startTestServer()
  H = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'one' })).data.token}` }
  H2 = { Authorization: `Bearer ${(await ctx.post('/api/tokens', { name: 'two' })).data.token}` }
})
after(() => ctx.close())

const tagsOf = (id) => ctx.db.prepare(`SELECT c.name || '/' || t.name AS n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id WHERE ft.file_id = ? AND c.is_system = 0 ORDER BY n`).all(id).map((r) => r.n)
const tag = async (ids, ...refs) => assert.equal((await ctx.post(`${A}/files/bulk`, { create_missing: true, updates: ids.map((file_id) => ({ file_id, add_tags: refs.map((r) => ({ category: r.split('/')[0], name: r.split('/')[1] })) })) }, H)).status, 200)
const undo = async (id, h = H) => ctx.post(`${A}/activity/${id}/undo`, {}, h)
const deleted = (id) => ctx.db.prepare('SELECT deleted_at FROM files WHERE id = ?').get(id).deleted_at

test('delete: needs confirm, previews, soft deletes, undo restores', async () => {
  const a = addFile(ctx, 'del-a.mp4'), b = addFile(ctx, 'del-b.mp4')
  let r = await ctx.post(`${A}/files/delete`, { file_ids: [a, b] }, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.needs_confirm, true)
  assert.equal(r.data.applied, false)
  assert.equal(r.data.moved_to_trash, 2)
  assert.equal(deleted(a), null)
  r = await ctx.post(`${A}/files/delete`, { file_ids: [a, b], confirm: true, dry_run: true }, H)
  assert.equal(r.data.applied, false); assert.equal(deleted(a), null)
  r = await ctx.post(`${A}/files/delete`, { file_ids: [a, b], confirm: true }, H)
  assert.equal(r.data.applied, true)
  assert.ok(r.data.activity_id)
  assert.ok(deleted(a) && deleted(b))
  assert.ok(existsSync(path.join(ctx.mediaDir, 'del-a.mp4'))) // nothing removed from disk
  assert.equal((await ctx.get(`${A}/files/${a}`, H)).status, 404)
  assert.equal((await ctx.post(`${A}/files/delete`, { file_ids: [a], confirm: true }, H)).status, 404)

  assert.equal((await undo(r.data.activity_id, H2)).status, 403) // someone else's change
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.equal(deleted(a), null)
  assert.equal((await undo(r.data.activity_id)).status, 409)
  const entry = (await ctx.get(`${A}/activity?id=${r.data.activity_id}`, H)).data
  assert.equal(entry.action, 'files.delete'); assert.ok(entry.reverted_at)
})

test('rename keeps the extension, refuses clashes, and undo renames back on disk', async () => {
  const id = addFile(ctx, 'ren-old.mp4'); addFile(ctx, 'ren-taken.mp4')
  let r = await ctx.post(`${A}/files/${id}/rename`, { filename: 'ren-new' }, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.file.filename, 'ren-new.mp4')
  assert.ok(existsSync(path.join(ctx.mediaDir, 'ren-new.mp4')) && !existsSync(path.join(ctx.mediaDir, 'ren-old.mp4')))
  assert.equal((await ctx.post(`${A}/files/${id}/rename`, { filename: 'ren-taken.mp4' }, H)).status, 409)
  assert.equal((await ctx.post(`${A}/files/${id}/rename`, { filename: '../evil.mp4' }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/files/${id}/rename`, { filename: 'bad..name.mp4' }, H)).status, 400)
  r = await ctx.post(`${A}/files/${id}/rename`, { filename: 'dry.mp4', dry_run: true }, H)
  assert.equal(r.data.applied, false)
  assert.ok(existsSync(path.join(ctx.mediaDir, 'ren-new.mp4')))
  const a = (await ctx.post(`${A}/files/${id}/rename`, { filename: 'ren-final.mp4' }, H)).data
  assert.equal((await undo(a.activity_id)).status, 200)
  assert.equal(ctx.db.prepare('SELECT filename FROM files WHERE id = ?').get(id).filename, 'ren-new.mp4')
  assert.ok(existsSync(path.join(ctx.mediaDir, 'ren-new.mp4')) && !existsSync(path.join(ctx.mediaDir, 'ren-final.mp4')))
})

test('merge folds tags, notes and source details into the keeper; undo restores everything', async () => {
  const keep = addFile(ctx, 'mrg-keep.mp4', { notes: 'keeper note' })
  const dup = addFile(ctx, 'mrg-dup.mp4', { notes: 'dup note', uploader_name: 'Ada', source_url: 'https://x.test/p', is_favorite: 1 })
  await tag([keep], 'Brand/Acme'); await tag([dup], 'Brand/Acme', 'Mood/Calm')
  let r = await ctx.post(`${A}/files/merge`, { keep_id: keep, merge_ids: [dup] }, H)
  assert.equal(r.data.needs_confirm, true); assert.equal(deleted(dup), null)
  assert.equal((await ctx.post(`${A}/files/merge`, { keep_id: keep, merge_ids: [keep], confirm: true }, H)).status, 400)
  r = await ctx.post(`${A}/files/merge`, { keep_id: keep, merge_ids: [dup], confirm: true }, H)
  assert.equal(r.data.applied, true)
  assert.deepEqual(r.data.tags_added, ['Mood/Calm'])
  assert.deepEqual(tagsOf(keep), ['Brand/Acme', 'Mood/Calm'])
  const k = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(keep)
  assert.match(k.notes, /keeper note[\s\S]*Merged from "mrg-dup.mp4"[\s\S]*dup note/)
  assert.equal(k.uploader_name, 'Ada'); assert.equal(k.source_url, 'https://x.test/p'); assert.equal(k.is_favorite, 1)
  assert.ok(deleted(dup))
  assert.equal((await undo(r.data.activity_id)).status, 200)
  const k2 = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(keep)
  assert.equal(k2.notes, 'keeper note'); assert.equal(k2.uploader_name, null); assert.equal(k2.is_favorite, 0)
  assert.deepEqual(tagsOf(keep), ['Brand/Acme'])
  assert.equal(deleted(dup), null)
  assert.deepEqual(tagsOf(dup), ['Brand/Acme', 'Mood/Calm'])
})

test('taxonomy: rename, move, merge, delete, reorder, guards, undo', async () => {
  const f1 = addFile(ctx, 'tx-1.mp4'), f2 = addFile(ctx, 'tx-2.mp4')
  await tag([f1], 'Genre/Comedy', 'Genre/Drama'); await tag([f2], 'Genre/Comedie')
  const edit = (b, h = H) => ctx.post(`${A}/taxonomy/edit`, b, h)

  assert.equal((await edit({ action: 'nope' })).status, 400)
  assert.equal((await edit({ action: 'rename_category', category: 'Aspect Ratio', new_name: 'AR' })).status, 403)
  let r = await edit({ action: 'rename_tag', category: 'Genre', tag: 'Drama', new_name: 'Comedy' })
  assert.equal(r.status, 409)
  r = await edit({ action: 'rename_category', category: 'Genre', new_name: 'Category' })
  assert.equal(r.data.applied, true)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tag_categories WHERE name = 'Category'").get().n, 1)
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tag_categories WHERE name = 'Genre'").get().n, 1)

  // merge needs confirm; moves file links, dedupes, deletes the source tag
  r = await edit({ action: 'merge_tags', category: 'Genre', tag: 'Comedie', into_tag: 'Comedy' })
  assert.equal(r.data.needs_confirm, true); assert.deepEqual(tagsOf(f2), ['Genre/Comedie'])
  r = await edit({ action: 'merge_tags', category: 'Genre', tag: 'Comedie', into_tag: 'Comedy', confirm: true })
  assert.equal(r.data.files_affected, 1)
  assert.deepEqual(tagsOf(f2), ['Genre/Comedy'])
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.deepEqual(tagsOf(f2), ['Genre/Comedie'])
  assert.deepEqual(tagsOf(f1), ['Genre/Comedy', 'Genre/Drama'])

  // move a tag to another category (and a clash is refused)
  await ctx.post(`${A}/categories`, { name: 'Tone', selection: 'single' }, H)
  r = await edit({ action: 'move_tag', category: 'Genre', tag: 'Drama', to_category: 'Tone' })
  assert.equal(r.data.applied, true)
  assert.deepEqual(tagsOf(f1), ['Genre/Comedy', 'Tone/Drama'])
  await tag([f2], 'Tone/Serious')
  r = await edit({ action: 'move_tag', category: 'Genre', tag: 'Comedy', to_category: 'Tone' })
  assert.equal(r.status, 422) // f1 would hold two Tone tags in a single-select category
  assert.match(r.data.error, /single-select/)

  // delete category: confirm, then undo brings back tags and links
  r = await edit({ action: 'delete_category', category: 'Tone' })
  assert.equal(r.data.needs_confirm, true)
  r = await edit({ action: 'delete_category', category: 'Tone', confirm: true })
  assert.equal(r.data.files_affected, 2)
  assert.deepEqual(tagsOf(f1), ['Genre/Comedy'])
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.deepEqual(tagsOf(f1), ['Genre/Comedy', 'Tone/Drama'])
  assert.deepEqual(tagsOf(f2), ['Genre/Comedie', 'Tone/Serious'])

  // reorder
  r = await edit({ action: 'reorder_categories', order: ['Tone', 'Genre'] })
  assert.equal(r.data.applied, true)
  let tax = (await ctx.get(`${A}/taxonomy`, H)).data
  const names = tax.categories.map((c) => c.name)
  assert.ok(names.indexOf('Tone') < names.indexOf('Genre') && names[0] === 'Tone')
  await edit({ action: 'reorder_tags', category: 'Genre', order: ['Comedie', 'Comedy'] })
  tax = (await ctx.get(`${A}/taxonomy`, H)).data
  assert.deepEqual(tax.categories.find((c) => c.name === 'Genre').tags.map((t) => t.name), ['Comedie', 'Comedy'])

  // merge categories
  await ctx.post(`${A}/categories`, { name: 'Style' }, H)
  await tag([f2], 'Style/Comedy')
  r = await edit({ action: 'merge_categories', category: 'Style', into_category: 'Genre', confirm: true })
  assert.equal(r.data.tags_merged, 1)
  assert.deepEqual(tagsOf(f2), ['Genre/Comedie', 'Genre/Comedy', 'Tone/Serious'])
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tag_categories WHERE name = 'Style'").get().n, 0)
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.deepEqual(tagsOf(f2), ['Genre/Comedie', 'Style/Comedy', 'Tone/Serious'])
})

test('folders: rename, move, delete (confirm) and undo', async () => {
  await ctx.post(`${A}/folders`, { path: 'Brands/Acme/2024' }, H)
  const f = addFile(ctx, 'fo-1.mp4')
  await ctx.patch(`${A}/files/${f}`, { folder_path: 'Brands/Acme' }, H)
  const edit = (b) => ctx.post(`${A}/folders/edit`, b, H)
  let r = await edit({ action: 'rename', folder: 'Brands/Acme', new_name: 'ACME' })
  assert.equal(r.data.renamed_to, 'Brands/ACME')
  r = await edit({ action: 'move', folder: 'Brands/ACME/2024', to: null })
  assert.equal(r.data.moved_to, '2024')
  r = await edit({ action: 'delete', folder: 'Brands/ACME' })
  assert.equal(r.data.needs_confirm, true)
  r = await edit({ action: 'delete', folder: 'Brands/ACME', confirm: true })
  assert.equal(r.data.moved_files, 1)
  assert.equal(ctx.db.prepare('SELECT folder_id FROM files WHERE id = ?').get(f).folder_id, ctx.db.prepare("SELECT id FROM folders WHERE name = 'Brands'").get().id)
  assert.equal((await undo(r.data.activity_id)).status, 200)
  const p = (await ctx.get(`${A}/files/${f}`, H)).data.folder_path
  assert.equal(p, 'Brands/ACME')
  assert.equal((await edit({ action: 'move', folder: 'Brands', to: 'Brands/ACME' })).status, 422) // into itself
  assert.equal((await edit({ action: 'delete', folder: 'Nope', confirm: true })).status, 404)
})

test('bulk_update by filter: dry run count, confirm above 25, undo', async () => {
  for (let i = 0; i < 30; i++) addFile(ctx, `bu-${i}.mp4`, { duration: i < 28 ? 5 : 90 })
  const body = (extra = {}) => ({ filter: { search: 'bu-', duration_max: 10 }, changes: { add_tags: [{ category: 'Batch', name: 'Short' }] }, create_missing: true, ...extra })
  let r = await ctx.post(`${A}/files/bulk-update`, body({ dry_run: true }), H)
  assert.equal(r.status, 200)
  assert.equal(r.data.matched, 28); assert.equal(r.data.applied, 0); assert.equal(r.data.preview.changed, 28)
  assert.equal(r.data.sample_file_ids.length, 20)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tags WHERE name = 'Short'").get().n, 0) // dry run created nothing
  r = await ctx.post(`${A}/files/bulk-update`, body(), H)
  assert.equal(r.data.needs_confirm, true); assert.equal(r.data.applied, 0)
  r = await ctx.post(`${A}/files/bulk-update`, body({ confirm: true }), H)
  assert.equal(r.data.applied, 28)
  assert.ok(r.data.activity_id)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name = 'Short'").get().n, 28)
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name = 'Short'").get().n, 0)
  // small matches apply without confirm
  r = await ctx.post(`${A}/files/bulk-update`, { filter: { search: 'bu-', duration_min: 60 }, changes: { notes: 'long' } }, H)
  assert.equal(r.data.applied, 2)
  assert.equal((await ctx.post(`${A}/files/bulk-update`, { filter: {}, changes: { notes: 'x' } }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/files/bulk-update`, { filter: { color: 'red' }, changes: { notes: 'x' } }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/files/bulk-update`, { filter: { search: 'bu-' }, changes: { delete: true } }, H)).status, 400)
  assert.equal((await ctx.post(`${A}/files/bulk-update`, { filter: { search: 'zzz-none' }, changes: { notes: 'x' } }, H)).data.matched, 0)
})

test('flag for review: leaves the agent queue, shows as flagged, cleared by a human review, undoable', async () => {
  const id = addFile(ctx, 'flag-1.mp4')
  let r = await ctx.patch(`${A}/files/${id}`, { flag: { reason: 'Could be a product demo or an ad', confidence: 0.4 }, mark_reviewed: true }, H)
  assert.equal(r.status, 422)
  r = await ctx.patch(`${A}/files/${id}`, { flag: { reason: 'Could be a product demo or an ad', confidence: 0.4 } }, H)
  assert.equal(r.status, 200)
  assert.equal(r.data.file.flag.reason, 'Could be a product demo or an ad')
  assert.equal(r.data.file.review.status, 'needs_review')
  assert.ok((await ctx.get(`${A}/files?status=flagged&fields=id`, H)).data.files.some((f) => f.id === id))
  assert.ok(!(await ctx.get(`${A}/files?status=pending&search=flag-1&fields=id`, H)).data.files.length)
  assert.ok((await ctx.get(`${A}/status`, H)).data.counts.flagged >= 1)
  assert.equal((await ctx.patch(`${A}/files/${id}`, { flag: { reason: '', confidence: 2 } }, H)).status, 422)
  const hist = (await ctx.get(`/api/files/${id}/history`)).data
  assert.ok(hist.events.some((e) => e.action === 'flagged'))
  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.equal(ctx.db.prepare('SELECT flagged_at FROM files WHERE id = ?').get(id).flagged_at, null)
  r = await ctx.patch(`${A}/files/${id}`, { flag: { reason: 'again' } }, H)
  await ctx.patch(`/api/files/${id}`, { mark_reviewed: true }) // a person reviews it
  assert.equal(ctx.db.prepare('SELECT flagged_at FROM files WHERE id = ?').get(id).flagged_at, null)
  assert.equal((await ctx.patch(`${A}/files/${id}`, { flag: null }, H)).status, 200)
})

test('style guide is stored, appended, undoable and delivered with next-batch', async () => {
  assert.equal((await ctx.get(`${A}/style-guide`, H)).data.style_guide, '')
  const put = (b) => fetch(ctx.baseUrl + `${A}/style-guide`, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (x) => ({ status: x.status, data: await x.json() }))
  let r = await put({ text: 'Tags are Title Case, singular.' })
  assert.equal(r.status, 200); assert.ok(r.data.activity_id)
  r = await put({ text: 'Create a tag only after 3 videos need it.', mode: 'append' })
  assert.equal((await ctx.get(`${A}/style-guide`, H)).data.style_guide, 'Tags are Title Case, singular.\n\nCreate a tag only after 3 videos need it.')
  assert.equal((await ctx.get(`${A}/taxonomy`, H)).data.style_guide.startsWith('Tags are'), true)
  assert.equal((await put({ text: 5 })).status, 400)

  addFile(ctx, 'nb-1.mp4'); addFile(ctx, 'nb-2.mp4')
  const nb = (await ctx.post(`${A}/queue/next-batch`, { limit: 2 }, H)).data
  assert.equal(nb.claimed, 2); assert.equal(nb.files.length, 2)
  assert.ok(nb.taxonomy.categories.length); assert.match(nb.style_guide, /Title Case/)
  assert.ok(Array.isArray(nb.workflow) && Array.isArray(nb.examples))
  assert.ok(nb.files[0].lease)
  assert.ok(nb.remaining.pending >= 0)

  assert.equal((await undo(r.data.activity_id)).status, 200)
  assert.equal((await ctx.get(`${A}/style-guide`, H)).data.style_guide, 'Tags are Title Case, singular.')
})

test('health check and metadata export', async () => {
  const id = addFile(ctx, 'hc-missing.mp4', { is_missing: 1 })
  const h = (await ctx.get(`${A}/health`, H)).data
  assert.equal(h.ok, false)
  const miss = h.issues.find((i) => i.code === 'missing_files')
  assert.equal(miss.severity, 'error')
  assert.ok(miss.sample.some((s) => s.file_id === id))
  assert.ok(h.issues.some((i) => i.code === 'unused_tags'))
  assert.equal(typeof h.tools.ffmpeg, 'boolean')

  let r = await ctx.post(`${A}/export`, { format: 'csv' }, H)
  assert.equal(r.data.saved, false); assert.match(r.data.content, /filename/)
  r = await ctx.post(`${A}/export`, { format: 'json' }, H)
  assert.ok(JSON.parse(r.data.content).files.length > 0)
  r = await ctx.post(`${A}/export`, { format: 'json', save: true }, H)
  assert.equal(r.data.saved, true)
  assert.ok(existsSync(r.data.path) && JSON.parse(readFileSync(r.data.path, 'utf8')).categories)
  assert.equal((await ctx.post(`${A}/export`, { format: 'xml' }, H)).status, 400)
})

test('transcripts: no audio, no backend, cached results, range filter', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = path.join(ctx.dataDir, 'tr'); spawnSync('mkdir', ['-p', dir])
  const silent = path.join(ctx.mediaDir, 'silent.mp4'), talk = path.join(ctx.mediaDir, 'talk.mp4')
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=4', '-pix_fmt', 'yuv420p', silent])
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-pix_fmt', 'yuv420p', '-shortest', talk])
  const s = addFile(ctx, 'silent.mp4', { filepath: silent, duration: 4 }), t = addFile(ctx, 'talk.mp4', { filepath: talk, duration: 4 })
  const { hooks, resetDetection } = await import('../src/services/transcribe.js')
  const orig = hooks.run
  try {
    let r = (await ctx.get(`${A}/files/${s}/transcript`, H)).data
    assert.equal(r.status, 'no_audio')
    // no backend installed
    hooks.run = async (cmd, args, o) => { if (cmd === 'python3' || cmd === 'whisper-cli') throw new Error('not installed'); return orig(cmd, args, o) }
    resetDetection()
    r = (await ctx.get(`${A}/files/${t}/transcript`, H)).data
    assert.equal(r.available, false); assert.match(r.reason, /whisper/i)
    // a fake faster-whisper
    let runs = 0
    hooks.run = async (cmd, args, o) => {
      if (cmd === 'python3' && args[1] === 'import faster_whisper') return { stdout: '' }
      if (cmd === 'python3' && args[0] === '-c') { runs++; return { stdout: 'warming up\n' + JSON.stringify({ language: 'en', segments: [{ start: 0.5, end: 1.5, text: 'hello there' }, { start: 2.5, end: 3.5, text: 'general kenobi' }] }) } }
      if (cmd === 'python3') throw new Error('not installed')
      return orig(cmd, args, o)
    }
    resetDetection()
    r = (await ctx.get(`${A}/files/${t}/transcript`, H)).data
    assert.equal(r.status, 'ok'); assert.equal(r.text, 'hello there general kenobi'); assert.equal(r.language, 'en'); assert.equal(r.cached, false)
    r = (await ctx.get(`${A}/files/${t}/transcript?start=2&end=4`, H)).data
    assert.equal(r.cached, true); assert.equal(r.text, 'general kenobi'); assert.equal(r.segments.length, 1)
    assert.equal(runs, 1)
    await ctx.get(`${A}/files/${t}/transcript?refresh=1`, H)
    assert.equal(runs, 2)
  } finally { hooks.run = orig; resetDetection() }
})

test('contact sheet of a time range', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const p = path.join(ctx.mediaDir, 'range.mp4')
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=10', '-pix_fmt', 'yuv420p', p])
  const id = addFile(ctx, 'range.mp4', { filepath: p, duration: 10, width: 160, height: 90 })
  let r = await ctx.get(`${A}/files/${id}/contact-sheet.jpg?count=4&start=2&end=6`, H)
  assert.equal(r.status, 200)
  assert.deepEqual(r.headers.get('x-frame-times').split(',').map(Number), [2.5, 3.5, 4.5, 5.5])
  r = await ctx.get(`${A}/files/${id}/contact-sheet.jpg?count=4&start=8`, H) // open end
  assert.deepEqual(r.headers.get('x-frame-times').split(',').map(Number), [8.25, 8.75, 9.25, 9.75])
  assert.equal((await ctx.get(`${A}/files/${id}/contact-sheet.jpg?start=20`, H)).status, 400)
  assert.equal((await ctx.get(`${A}/files/${id}/contact-sheet.jpg?start=5&end=5`, H)).status, 400)
  assert.equal((await ctx.get(`${A}/files/${id}/contact-sheet.jpg?start=x`, H)).status, 400)
})

test('import from a pasted list or CSV, and multi-video posts', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { hooks } = await import('../src/services/import/importJobs.js')
  const fx = path.join(ctx.dataDir, 'fx2'); spawnSync('mkdir', ['-p', fx])
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=7', '-pix_fmt', 'yuv420p', path.join(fx, 'one.mp4')])
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=size=160x90:rate=10', '-t', '7', '-pix_fmt', 'yuv420p', path.join(fx, 'two.mp4')])
  const waitJob = async (id) => { for (let i = 0; i < 300; i++) { const j = (await ctx.get(`${A}/import/jobs/${id}`, H)).data; if (j.done) return j; await new Promise((r) => setTimeout(r, 100)) } assert.fail('timeout') }
  const origDl = hooks.download, origPage = hooks.fetchPage, origPost = hooks.downloadPost
  hooks.download = async (url, { outputDir }) => { const d = path.join(outputDir, `[${path.basename(url)}] clip.mp4`); copyFileSync(path.join(fx, 'one.mp4'), d); return { ok: true, filepath: d } }
  const video = (n) => `<video data-sources="[{&quot;src&quot;:&quot;https://m.test/${n}.mp4&quot;,&quot;type&quot;:&quot;video/mp4&quot;}]"></video>`
  hooks.fetchPage = async (url) => { if (url.includes('multi')) return { finalUrl: url, html: '<article data-activity-urn="urn:li:activity:9">' + video(1) + video(2) + '</article><script type="application/ld+json">{"@type":"VideoObject","creator":{"name":"Poster P"},"description":"A post"}</script>' }; throw new Error('offline') }
  hooks.downloadPost = async ({ mediaDir }) => {
    copyFileSync(path.join(fx, 'one.mp4'), path.join(mediaDir, '[9] part 1.mp4')); copyFileSync(path.join(fx, 'two.mp4'), path.join(mediaDir, '[9] part 2.mp4'))
    return [{ filename: '[9] part 1.mp4', notes: 'Item 1 of 2' }, { filename: '[9] part 2.mp4', notes: 'Item 2 of 2' }]
  }
  try {
    // lines mode: URLs found anywhere in pasted text, dry run
    let r = await ctx.post(`${A}/import/list`, { text: 'Please import https://v.test/a, and (https://v.test/b).\nhttps://v.test/a', dry_run: true }, H)
    assert.equal(r.status, 202); assert.equal(r.data.parsed, 2)
    let j = await waitJob(r.data.id)
    assert.deepEqual(j.items.map((i) => i.status), ['would_import', 'would_import'])
    assert.equal((await ctx.post(`${A}/import/list`, { text: 'no links here' }, H)).status, 400)
    assert.equal((await ctx.post(`${A}/import/list`, { text: 'a,b\n1,2', format: 'csv' }, H)).status, 400)

    // CSV: columns map to per-item details; rows without a url are reported
    r = await ctx.post(`${A}/import/list`, { text: 'Link,Author,Caption,Post ID\nhttps://v.test/csv1,"Ada, L","hello ""world""",555\nnot a url,x,y,z\n' }, H)
    assert.equal(r.data.parsed, 1); assert.equal(r.data.warnings.length, 1)
    j = await waitJob(r.data.id)
    const row = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(j.items[0].file_id)
    assert.equal(row.uploader_name, 'Ada, L'); assert.equal(row.description, 'hello "world"'); assert.equal(row.source_post_id, '555')

    // multi-video post: error by default, import_all brings every clip in as one group
    r = await ctx.post(`${A}/import/urls`, { urls: ['https://www.linkedin.com/posts/multi-9'] }, H)
    j = await waitJob(r.data.id)
    assert.equal(j.items[0].error_code, 'multi_video_post'); assert.match(j.items[0].error, /import_all/)
    r = await ctx.post(`${A}/import/urls`, { urls: ['https://www.linkedin.com/posts/multi-9'], multi_video: 'import_all', dry_run: true }, H)
    j = await waitJob(r.data.id)
    assert.equal(j.items[0].status, 'would_import'); assert.equal(j.items[0].would, 'import_group'); assert.equal(j.items[0].media_count, 2)
    r = await ctx.post(`${A}/import/urls`, { items: [{ url: 'https://www.linkedin.com/posts/multi-9', uploader: 'Poster Explicit' }], multi_video: 'import_all' }, H)
    j = await waitJob(r.data.id)
    assert.equal(j.items[0].status, 'imported'); assert.equal(j.items[0].file_ids.length, 2)
    assert.ok(j.items[0].group_id)
    const rows = j.items[0].file_ids.map((id) => ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(id))
    assert.ok(rows.every((x) => x.group_id === rows[0].group_id && x.source_url === 'https://www.linkedin.com/posts/multi-9' && x.uploader_name === 'Poster Explicit'))
    assert.equal((await ctx.post(`${A}/import/urls`, { urls: ['http://x'], multi_video: 'maybe' }, H)).status, 400)
  } finally { hooks.download = origDl; hooks.fetchPage = origPage; hooks.downloadPost = origPost }
})

test('whisper.cpp backend: runs the CLI and reads its JSON (CLI output is simulated; see docs for real-install status)', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const p = path.join(ctx.mediaDir, 'cpp.mp4')
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-pix_fmt', 'yuv420p', '-shortest', p])
  const id = addFile(ctx, 'cpp.mp4', { filepath: p, duration: 3 })
  const { hooks, resetDetection } = await import('../src/services/transcribe.js')
  const orig = hooks.run, env = { bin: process.env.WHISPER_CPP_BIN, model: process.env.WHISPER_MODEL }
  process.env.WHISPER_CPP_BIN = '/usr/local/bin/whisper-cli'; process.env.WHISPER_MODEL = path.join(ctx.dataDir, 'mock-model.bin')
  writeFileSync(process.env.WHISPER_MODEL, 'mock')
  let called
  hooks.run = async (cmd, args, o) => {
    if (cmd === '/usr/local/bin/whisper-cli') {
      if (args.includes('-oj')) {
        called = args
        writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ result: { language: 'en' }, transcription: [{ offsets: { from: 0, to: 1500 }, text: ' Hello world.' }, { offsets: { from: 1500, to: 2800 }, text: ' Second part.' }, { offsets: { from: 2800, to: 9000 }, text: ' [MUSIC]' }, { offsets: { from: 9000, to: 9500 }, text: ' ♪ (upbeat music) ♪' }] }))
      }
      return { stdout: '' }
    }
    if (cmd === 'python3') throw new Error('absent')
    return orig(cmd, args, o)
  }
  resetDetection()
  try {
    const r = (await ctx.get(`${A}/files/${id}/transcript`, H)).data
    assert.equal(r.status, 'ok'); assert.equal(r.text, 'Hello world. Second part.'); assert.equal(r.language, 'en')
    assert.deepEqual(r.segments[1], { start: 1.5, end: 2.8, text: 'Second part.' })
    assert.equal(r.segments.length, 2, 'sound labels such as [MUSIC] are not speech')
    assert.match(r.model, /^whisper\.cpp:/)
    assert.deepEqual(called.slice(0, 4), ['-m', process.env.WHISPER_MODEL, '-f', called[3]])
    assert.match(called[3], /audio\.wav$/)
  } finally {
    hooks.run = orig; resetDetection()
    for (const [k, v] of [['WHISPER_CPP_BIN', env.bin], ['WHISPER_MODEL', env.model]]) v === undefined ? delete process.env[k] : (process.env[k] = v)
  }
})

test('bulk filters reject deleted tags alone or mixed with valid IDs and reject malformed IDs', async () => {
  const file = addFile(ctx, 'stale-filter.mp4')
  await tag([file], 'Filter/Valid', 'Filter/Deleted')
  const id = (name) => ctx.db.prepare('SELECT id FROM tags WHERE name = ?').get(name).id
  const good = id('Valid'), stale = id('Deleted')
  ctx.db.prepare('DELETE FROM tags WHERE id = ?').run(stale)
  const write = (tags) => ctx.post(`${A}/files/bulk-update`, { filter: { tags }, changes: { notes: 'bad write' }, confirm: true }, H)
  for (const tags of [String(stale), `${good},${stale}`, `${good},oops`, `${good},`, '', '0', '1e0', -1, 1.5, [], [null], [[good]], false, null]) {
    assert.equal((await write(tags)).status, 400, JSON.stringify(tags))
  }
  assert.equal((await ctx.get(`/api/files?tags=${stale}`)).status, 400)
  assert.equal((await ctx.get(`${A}/files?tags=${good},${stale}`, H)).status, 400)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM files WHERE notes='bad write'").get().n, 0)
  assert.equal((await write(`${good},${good}`)).data.matched, 1)
})

test('merge undo rejects later keeper edits and changed tag links atomically', async () => {
  const keep = addFile(ctx, 'keeper.mp4')
  const dup = addFile(ctx, 'duplicate.mp4', { notes: 'original' })
  await tag([dup], 'Merge/Unique')
  const { data } = await ctx.post(`${A}/files/merge`, { keep_id: keep, merge_ids: [dup], confirm: true }, H)
  const notes = () => ctx.db.prepare('SELECT notes FROM files WHERE id=?').get(keep).notes
  const merged = notes()
  await ctx.patch(`/api/files/${keep}`, { notes: 'later' })
  assert.equal((await undo(data.activity_id)).status, 409)
  assert.equal(notes(), 'later')
  assert.ok(deleted(dup))
  await ctx.patch(`/api/files/${keep}`, { notes: merged })
  ctx.db.prepare('UPDATE file_tags SET confidence=0.7 WHERE file_id=?').run(keep)
  assert.equal((await undo(data.activity_id)).status, 409)
  assert.ok(deleted(dup))
  assert.deepEqual(tagsOf(keep), ['Merge/Unique'])
  assert.equal(notes(), merged)
})

test('rename undo rejects occupied destinations before moving anything', async () => {
  const id = addFile(ctx, 'before.mp4')
  const { data } = await ctx.post(`${A}/files/${id}/rename`, { filename: 'after.mp4' }, H)
  const old = path.join(ctx.mediaDir, 'before.mp4')
  writeFileSync(old, 'new owner')
  assert.equal((await undo(data.activity_id)).status, 409)
  assert.equal(readFileSync(old, 'utf8'), 'new owner')
  assert.equal(ctx.db.prepare('SELECT filename FROM files WHERE id=?').get(id).filename, 'after.mp4')
  unlinkSync(old)
  assert.equal((await undo(data.activity_id)).status, 200)
})
