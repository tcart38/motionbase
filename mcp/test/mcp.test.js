import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
let api, port, client
const seen = []

before(async () => {
  api = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
      if (req.headers.authorization !== 'Bearer mb_test') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"bad token"}') }
      if (req.url.startsWith('/api/agent/v1/files/7/contact-sheet.jpg')) { res.writeHead(200, { 'content-type': 'image/jpeg', 'x-frame-times': '1.0,2.0' }); return res.end(JPEG) }
      if (req.url.startsWith('/api/agent/v1/files?') && req.url.includes('export=csv')) { res.writeHead(200, { 'content-type': 'text/csv', 'x-total-count': '2', 'x-next-cursor': '42' }); return res.end('id,filename\r\n1,a.mp4\r\n') }
      if (req.url === '/api/agent/v1/files/7/download-url') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ file_id: 7, filename: 'a.mp4', url: 'http://h/dl/7/a.mp4?exp=1&sig=s', expires_at: '2030-01-01T00:00:00.000Z', size_bytes: 2097152, mime_type: 'video/mp4' })) }
      if (req.url === '/api/agent/v1/start-here') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ all_clear: false, steps: [{ n: 1, who: 'agent', say: '5 videos are not cataloged.', tool: 'motionbase_catalog_start' }, { n: 2, who: 'human', say: 'Draft run #4 awaits approval.', tool: 'motionbase_catalog_runs' }] })) }
      if (req.url === '/api/agent/v1/files/bulk') { res.writeHead(422, { 'content-type': 'application/json' }); return res.end('{"error":"validation failed","errors":[{"index":0,"errors":["unknown tag"]}]}') }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"pending":3}')
    })
  })
  await new Promise((r) => api.listen(0, r))
  port = api.address().port
  client = new Client({ name: 'test', version: '0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'stdio.js')],
    env: { ...process.env, MOTIONBASE_URL: `http://127.0.0.1:${port}`, MOTIONBASE_TOKEN: 'mb_test' },
  }))
})
after(async () => { await client?.close(); api?.close() })

test('lists exactly the documented tools', async () => {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((x) => x.name.replace('motionbase_', '')).sort(), [
    'catalog_next', 'catalog_renew', 'catalog_runs', 'catalog_start', 'catalog_submit', 'edit_library', 'find_duplicates', 'get_file', 'import',
    'list_files', 'manage_files', 'search_moments', 'start_here', 'status', 'taxonomy', 'undo', 'update_files', 'view_video'])
})

test('status calls the API with the bearer token', async () => {
  const r = await client.callTool({ name: 'motionbase_status', arguments: {} })
  assert.match(r.content[0].text, /"pending": 3/)
  assert.equal(seen.at(-1).auth, 'Bearer mb_test')
})

test('contact sheet comes back as an image with timestamps', async () => {
  const r = await client.callTool({ name: 'motionbase_view_video', arguments: { id: 7 } })
  assert.equal(r.content[0].type, 'image')
  assert.equal(r.content[0].mimeType, 'image/jpeg')
  assert.equal(Buffer.from(r.content[0].data, 'base64').length, JPEG.length)
  assert.match(r.content[1].text, /1\.0,2\.0/)
})

test('API validation errors are returned to the model, not thrown', async () => {
  const r = await client.callTool({ name: 'motionbase_update_files', arguments: { updates: [{ file_id: 1, add_tags: [{ category: 'X', name: 'Y' }] }], dry_run: true } })
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /422.*validation failed[\s\S]*unknown tag/)
})

test('list_files passes the new filters and returns CSV with the cursor', async () => {
  const r = await client.callTool({ name: 'motionbase_list_files', arguments: { export: 'csv', has_source: false, uploader: 'Ada', duration_min: 5, page_size: 1000, fields: 'id,filename' } })
  assert.equal(r.content[0].text, 'id,filename\r\n1,a.mp4\r\n')
  assert.match(r.content[1].text, /total=2 next_cursor=42/)
  const url = new URL('http://x' + seen.at(-1).url)
  assert.equal(url.searchParams.get('has_source'), 'false')
  assert.equal(url.searchParams.get('uploader'), 'Ada')
  assert.equal(url.searchParams.get('duration_min'), '5')
  assert.equal(url.searchParams.get('page_size'), '1000')
  assert.equal(url.searchParams.get('export'), 'csv')

  await client.callTool({ name: 'motionbase_list_files', arguments: { compact: true } })
  assert.equal(new URL('http://x' + seen.at(-1).url).searchParams.get('compact'), '1')
})

test('import_urls forwards per-item details, dry_run and on_duplicate', async () => {
  await client.callTool({ name: 'motionbase_import', arguments: { items: [{ url: 'https://x.test/1', uploader: 'Ada', source_post_id: '9' }], dry_run: true, on_duplicate: 'enrich' } })
  const last = seen.at(-1)
  assert.equal(last.method, 'POST')
  assert.equal(last.url, '/api/agent/v1/import/urls')
  assert.deepEqual(JSON.parse(last.body), { items: [{ url: 'https://x.test/1', uploader: 'Ada', source_post_id: '9' }], dry_run: true, on_duplicate: 'enrich' })
  const bad = await client.callTool({ name: 'motionbase_import', arguments: { on_duplicate: 'merge', urls: ['http://x'] } })
  assert.equal(bad.isError, true)
})

test('update_files accepts the source fields; find_duplicates finds groups or the nearest videos', async () => {
  await client.callTool({ name: 'motionbase_update_files', arguments: { updates: [{ file_id: 3, uploader: 'Ada', source_url: 'https://x.test/p', description: null, source_post_id: '7', upload_source: 'import' }], dry_run: true } })
  assert.deepEqual(JSON.parse(seen.at(-1).body).updates[0], { file_id: 3, uploader: 'Ada', source_url: 'https://x.test/p', description: null, source_post_id: '7', upload_source: 'import' })

  await client.callTool({ name: 'motionbase_find_duplicates', arguments: { min_similarity: 0.95, max_compute: 10 } })
  assert.match(seen.at(-1).url, /^\/api\/agent\/v1\/duplicates\?/)
  assert.equal(new URL('http://x' + seen.at(-1).url).searchParams.get('min_similarity'), '0.95')

  await client.callTool({ name: 'motionbase_find_duplicates', arguments: { url: 'https://x.test/v', limit: 3 } })
  assert.equal(seen.at(-1).url, '/api/agent/v1/match')
  assert.deepEqual(JSON.parse(seen.at(-1).body), { url: 'https://x.test/v', limit: 3 })
})

const last = () => seen.at(-1)
const body = () => JSON.parse(last().body)

test('control tools post to the right endpoints with confirm/dry_run', async () => {
  const run = (name, args) => client.callTool({ name: 'motionbase_' + name, arguments: args })
  await run('manage_files', { action: 'delete', file_ids: [1, 2], confirm: true })
  assert.equal(last().url, '/api/agent/v1/files/delete'); assert.deepEqual(body(), { file_ids: [1, 2], confirm: true })
  await run('manage_files', { action: 'rename', id: 5, filename: 'x.mp4', dry_run: true })
  assert.equal(last().url, '/api/agent/v1/files/5/rename'); assert.deepEqual(body(), { filename: 'x.mp4', dry_run: true })
  await run('manage_files', { action: 'merge', keep_id: 1, merge_ids: [2, 3] })
  assert.equal(last().url, '/api/agent/v1/files/merge'); assert.deepEqual(body(), { keep_id: 1, merge_ids: [2, 3] })
  assert.equal((await run('manage_files', { action: 'rename', id: 5 })).isError, true)
  await run('edit_library', { action: 'merge_tags', category: 'Genre', tag: 'Comedie', into_tag: 'Comedy', confirm: true })
  assert.equal(last().url, '/api/agent/v1/taxonomy/edit'); assert.deepEqual(body(), { action: 'merge_tags', category: 'Genre', tag: 'Comedie', into_tag: 'Comedy', confirm: true })
  await run('edit_library', { action: 'move_folder', folder: 'A/B', to: null })
  assert.equal(last().url, '/api/agent/v1/folders/edit'); assert.deepEqual(body(), { action: 'move', folder: 'A/B', to: null })
  await run('edit_library', { action: 'create_tag', category: 'Genre', tag: 'Noir' })
  assert.equal(last().url, '/api/agent/v1/tags'); assert.deepEqual(body(), { name: 'Noir', category: 'Genre' })
  await run('edit_library', { action: 'create_folder', folder: 'A/C' })
  assert.equal(last().url, '/api/agent/v1/folders'); assert.deepEqual(body(), { path: 'A/C' })
  assert.equal((await run('edit_library', { action: 'explode' })).isError, true)
  await run('update_files', { filter: { has_source: false, duration_max: 30 }, changes: { add_tags: [{ category: 'X', name: 'Y' }], flag: { reason: 'unsure', confidence: 0.3 } }, dry_run: true })
  assert.equal(last().url, '/api/agent/v1/files/bulk-update'); assert.equal(body().changes.flag.reason, 'unsure'); assert.equal(body().filter.has_source, false)
  assert.equal((await run('update_files', { updates: [{ file_id: 1 }], filter: { search: 'x' }, changes: {} })).isError, true, 'never guess which of the two was meant')
  await run('undo', { activity_id: 12 })
  assert.equal(last().url, '/api/agent/v1/activity/12/undo')
})

test('the style guide is written with PUT', async () => {
  await client.callTool({ name: 'motionbase_edit_library', arguments: { action: 'set_style_guide', text: 'Title Case', mode: 'append' } })
  assert.equal(last().method, 'PUT'); assert.equal(last().url, '/api/agent/v1/style-guide'); assert.deepEqual(body(), { text: 'Title Case', mode: 'append' })
})

test('import modes, transcript, range sheet and status sections', async () => {
  const run = (name, args) => client.callTool({ name: 'motionbase_' + name, arguments: args })
  await run('import', { text: 'https://x.test/1', dry_run: true, multi_video: 'import_all' })
  assert.equal(last().url, '/api/agent/v1/import/list'); assert.deepEqual(body(), { text: 'https://x.test/1', dry_run: true, multi_video: 'import_all' })
  await run('import', { folder: '/import/a', mode: 'link' })
  assert.equal(last().url, '/api/agent/v1/import/folder'); assert.deepEqual(body(), { path: '/import/a', mode: 'link' })
  await run('import', { job_id: 'j1', retry: true })
  assert.equal(last().url, '/api/agent/v1/import/jobs/j1/retry')
  await run('import', {})
  assert.deepEqual([last().method, last().url.replace(/\?$/, '')], ['GET', '/api/agent/v1/import/jobs'])
  assert.equal((await run('import', { text: 'x', folder: '/y' })).isError, true)
  await run('get_file', { id: 3, include: ['transcript'], start: 1, end: 2 })
  assert.match(last().url, /^\/api\/agent\/v1\/files\/3\/transcript\?start=1&end=2/)
  await run('view_video', { id: 7, start: 12, end: 20, count: 6 })
  const u = new URL('http://x' + last().url)
  assert.equal(u.searchParams.get('start'), '12'); assert.equal(u.searchParams.get('end'), '20'); assert.equal(u.searchParams.get('count'), '6')
  for (const [section, url] of [['health', '/health'], ['backlog', '/catalog/backlog'], ['activity', '/activity']]) {
    await run('status', { section })
    assert.equal(last().url.replace(/\?$/, ''), '/api/agent/v1' + url)
  }
})

test('get_file can include a resource_link with size and type', async () => {
  const r = await client.callTool({ name: 'motionbase_get_file', arguments: { id: 7, include: ['url'] } })
  const link = r.content[1]
  assert.equal(link.type, 'resource_link')
  assert.equal(link.uri, 'http://h/dl/7/a.mp4?exp=1&sig=s')
  assert.equal(link.mimeType, 'video/mp4')
  assert.match(link.description, /2\.0 MB/)
})

test('catalog audit is read-only and passes the page cursor and decision filter', async () => {
  const result = await client.callTool({name:'motionbase_catalog_runs',arguments:{run_id:9,after:5,limit:4,state:'moments'}})
  assert(!result.isError)
  const request = seen.at(-1)
  assert.equal(request.method, 'GET')
  const url = new URL(request.url, 'http://localhost')
  assert.equal(url.pathname, '/api/agent/v1/catalog/9/report')
  assert.deepEqual(Object.fromEntries(url.searchParams), {after:'5',limit:'4',state:'moments'})
})

test('catalog submission preserves timed evidence, requested and returned sampling, usage and pending labels', async () => {
  const args = {
    model:'fixture',lease:'mock',outcome:'done',watched_full_video:true,dry_run:true,evidence:'0s title through 2s fade',
    methodology:'contiguous windows', reasoning_effort:'high',prompt_version:'fixture',
    tags:[{category_id:2,name:'Fade',confidence:.9,evidence:'At 1s the letters fade.'}],
    moments:[{start_ms:0,end_ms:1800,title:'Fade',description:'The wordmark fades in.',confidence:.88,evidence:'At 1s',tags:['Motion/Fade']}],
    coverage:{source:'model',status:'unverifiable',duration_ms:2000,has_audio:false,audio_status:'absent',
      windows:[{start_ms:0,end_ms:2000,pages:2,pagination_complete:true,fps:8,frame_count:16,audio:false,frames:true}]},
    usage:{total_tokens:1200,cached_input_tokens:200,estimated_cost_usd:0.002},
  }
  const result = await client.callTool({name:'motionbase_catalog_submit',arguments:{...args,ai_description:'   '}})
  assert(!result.isError, result.content[0].text)
  assert.deepEqual(JSON.parse(seen.at(-1).body),args)
})

test('the server tells every client to call motionbase_start_here first', async () => {
  assert.match(client.getInstructions(), /Call motionbase_start_here FIRST/)
  const { tools } = await client.listTools()
  const names = tools.map((t) => t.name)
  for (const n of ['motionbase_start_here', 'motionbase_catalog_start']) assert.ok(names.includes(n), n)
  assert.match(tools.find((t) => t.name === 'motionbase_start_here').description, /CALL THIS FIRST/)
})

test('start_here renders a compact numbered checklist and marks human steps', async () => {
  const r = await client.callTool({ name: 'motionbase_start_here', arguments: {} })
  assert.equal(r.content[0].text, '1. 5 videos are not cataloged. (tool: motionbase_catalog_start)\n2. ASK THE HUMAN: Draft run #4 awaits approval. (to check progress: motionbase_catalog_runs)')
  assert.equal(seen.at(-1).url, '/api/agent/v1/start-here')
})

test('catalog_start carries only the given options', async () => {
  await client.callTool({ name: 'motionbase_catalog_start', arguments: { limit: 20 } })
  assert.deepEqual([seen.at(-1).method, seen.at(-1).url], ['POST', '/api/agent/v1/catalog/start'])
  assert.deepEqual(JSON.parse(seen.at(-1).body), { limit: 20 })
})
