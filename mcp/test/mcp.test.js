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
      if (req.url === '/api/agent/v1/queue/next-batch') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ claimed: 1, files: [{ id: 7, filename: 'a.mp4' }], taxonomy: { categories: [] }, style_guide: 'Title Case' })) }
      if (req.url === '/api/agent/v1/files/7/download-url') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ file_id: 7, filename: 'a.mp4', url: 'http://h/dl/7/a.mp4?exp=1&sig=s', expires_at: '2030-01-01T00:00:00.000Z', size_bytes: 2097152, mime_type: 'video/mp4' })) }
      if (req.url === '/api/agent/v1/start-here') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ all_clear: false, steps: [{ n: 1, who: 'agent', say: '5 videos are not cataloged.', tool: 'motionbase_catalog_draft_run' }, { n: 2, who: 'human', say: 'Draft run #4 awaits approval.', tool: 'motionbase_catalog_report' }] })) }
      if (req.url === '/api/agent/v1/catalog/draft') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 4, state: 'paused', body })) }
      if (req.url === '/api/agent/v1/export') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ saved: false, format: 'csv', bytes: 5, content: 'a,b\r\n' })) }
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

test('lists the tools', async () => {
  const { tools } = await client.listTools()
  const names = tools.map((t) => t.name)
  for (const n of ['motionbase_status', 'motionbase_taxonomy', 'motionbase_view_contact_sheet', 'motionbase_claim_files', 'motionbase_update_files', 'motionbase_import_urls', 'motionbase_import_folder', 'motionbase_import_job', 'motionbase_find_duplicates', 'motionbase_match_candidates', 'motionbase_delete_files', 'motionbase_rename_file', 'motionbase_merge_files', 'motionbase_edit_taxonomy', 'motionbase_edit_folder', 'motionbase_bulk_update', 'motionbase_undo', 'motionbase_next_batch', 'motionbase_style_guide', 'motionbase_get_transcript', 'motionbase_import_list', 'motionbase_health', 'motionbase_export', 'motionbase_get_file_url', 'motionbase_search_moments', 'motionbase_get_moments']) assert.ok(names.includes(n), n)
})

test('status calls the API with the bearer token', async () => {
  const r = await client.callTool({ name: 'motionbase_status', arguments: {} })
  assert.match(r.content[0].text, /"pending": 3/)
  assert.equal(seen.at(-1).auth, 'Bearer mb_test')
})

test('contact sheet comes back as an image with timestamps', async () => {
  const r = await client.callTool({ name: 'motionbase_view_contact_sheet', arguments: { id: 7 } })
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
  await client.callTool({ name: 'motionbase_import_urls', arguments: { items: [{ url: 'https://x.test/1', uploader: 'Ada', source_post_id: '9' }], dry_run: true, on_duplicate: 'enrich' } })
  const last = seen.at(-1)
  assert.equal(last.method, 'POST')
  assert.equal(last.url, '/api/agent/v1/import/urls')
  assert.deepEqual(JSON.parse(last.body), { items: [{ url: 'https://x.test/1', uploader: 'Ada', source_post_id: '9' }], dry_run: true, on_duplicate: 'enrich' })
  const bad = await client.callTool({ name: 'motionbase_import_urls', arguments: { on_duplicate: 'merge', urls: ['http://x'] } })
  assert.equal(bad.isError, true)
})

test('update_files accepts the source fields; find_duplicates and match_candidates call the API', async () => {
  await client.callTool({ name: 'motionbase_update_files', arguments: { updates: [{ file_id: 3, uploader: 'Ada', source_url: 'https://x.test/p', description: null, source_post_id: '7', upload_source: 'import' }], dry_run: true } })
  assert.deepEqual(JSON.parse(seen.at(-1).body).updates[0], { file_id: 3, uploader: 'Ada', source_url: 'https://x.test/p', description: null, source_post_id: '7', upload_source: 'import' })

  await client.callTool({ name: 'motionbase_find_duplicates', arguments: { min_similarity: 0.95, max_compute: 10 } })
  assert.match(seen.at(-1).url, /^\/api\/agent\/v1\/duplicates\?/)
  assert.equal(new URL('http://x' + seen.at(-1).url).searchParams.get('min_similarity'), '0.95')

  await client.callTool({ name: 'motionbase_match_candidates', arguments: { url: 'https://x.test/v', limit: 3 } })
  assert.equal(seen.at(-1).url, '/api/agent/v1/match')
  assert.deepEqual(JSON.parse(seen.at(-1).body), { url: 'https://x.test/v', limit: 3 })
})

const last = () => seen.at(-1)
const body = () => JSON.parse(last().body)

test('control tools post to the right endpoints with confirm/dry_run', async () => {
  await client.callTool({ name: 'motionbase_delete_files', arguments: { file_ids: [1, 2], confirm: true } })
  assert.equal(last().url, '/api/agent/v1/files/delete'); assert.deepEqual(body(), { file_ids: [1, 2], confirm: true })
  await client.callTool({ name: 'motionbase_rename_file', arguments: { id: 5, filename: 'x.mp4', dry_run: true } })
  assert.equal(last().url, '/api/agent/v1/files/5/rename'); assert.deepEqual(body(), { filename: 'x.mp4', dry_run: true })
  await client.callTool({ name: 'motionbase_merge_files', arguments: { keep_id: 1, merge_ids: [2, 3] } })
  assert.equal(last().url, '/api/agent/v1/files/merge')
  await client.callTool({ name: 'motionbase_edit_taxonomy', arguments: { action: 'merge_tags', category: 'Genre', tag: 'Comedie', into_tag: 'Comedy', confirm: true } })
  assert.equal(last().url, '/api/agent/v1/taxonomy/edit'); assert.equal(body().action, 'merge_tags')
  await client.callTool({ name: 'motionbase_edit_folder', arguments: { action: 'move', folder: 'A/B', to: null } })
  assert.deepEqual(body(), { action: 'move', folder: 'A/B', to: null })
  await client.callTool({ name: 'motionbase_bulk_update', arguments: { filter: { has_source: false, duration_max: 30 }, changes: { add_tags: [{ category: 'X', name: 'Y' }], flag: { reason: 'unsure', confidence: 0.3 } }, dry_run: true } })
  assert.equal(last().url, '/api/agent/v1/files/bulk-update'); assert.equal(body().changes.flag.reason, 'unsure'); assert.equal(body().filter.has_source, false)
  await client.callTool({ name: 'motionbase_undo', arguments: { activity_id: 12 } })
  assert.equal(last().url, '/api/agent/v1/activity/12/undo')
  const bad = await client.callTool({ name: 'motionbase_edit_taxonomy', arguments: { action: 'explode' } })
  assert.equal(bad.isError, true)
})

test('style guide reads with GET and writes with PUT', async () => {
  await client.callTool({ name: 'motionbase_style_guide', arguments: {} })
  assert.equal(last().method, 'GET'); assert.equal(last().url, '/api/agent/v1/style-guide')
  await client.callTool({ name: 'motionbase_style_guide', arguments: { text: 'Title Case', mode: 'append' } })
  assert.equal(last().method, 'PUT'); assert.deepEqual(body(), { text: 'Title Case', mode: 'append' })
})

test('next_batch can attach a contact sheet image per file', async () => {
  let r = await client.callTool({ name: 'motionbase_next_batch', arguments: { limit: 1 } })
  assert.equal(r.content.length, 1); assert.match(r.content[0].text, /Title Case/)
  r = await client.callTool({ name: 'motionbase_next_batch', arguments: { limit: 1, images: true } })
  assert.equal(r.content.length, 3)
  await client.callTool({ name: 'motionbase_next_batch', arguments: { limit: 20, images:true } })
  assert.equal(JSON.parse(seen.at(-2).body).limit,6)
  assert.equal(r.content[2].type, 'image'); assert.match(r.content[1].text, /File 7 \(a.mp4\)/)
})

test('intake, transcript, range sheet, health and export', async () => {
  await client.callTool({ name: 'motionbase_import_list', arguments: { text: 'https://x.test/1', dry_run: true, multi_video: 'import_all' } })
  assert.equal(last().url, '/api/agent/v1/import/list'); assert.equal(body().multi_video, 'import_all')
  await client.callTool({ name: 'motionbase_get_transcript', arguments: { id: 3, start: 1, end: 2 } })
  assert.match(last().url, /^\/api\/agent\/v1\/files\/3\/transcript\?/)
  await client.callTool({ name: 'motionbase_view_contact_sheet', arguments: { id: 7, start: 12, end: 20, count: 6 } })
  const u = new URL('http://x' + last().url)
  assert.equal(u.searchParams.get('start'), '12'); assert.equal(u.searchParams.get('end'), '20'); assert.equal(u.searchParams.get('count'), '6')
  await client.callTool({ name: 'motionbase_health', arguments: {} })
  assert.equal(last().url, '/api/agent/v1/health')
  const r = await client.callTool({ name: 'motionbase_export', arguments: { format: 'csv' } })
  assert.equal(r.content[0].text, 'a,b\r\n')
})

test('get_file_url returns a resource_link with size and type', async () => {
  const r = await client.callTool({ name: 'motionbase_get_file_url', arguments: { id: 7 } })
  assert.equal(r.content[0].type, 'resource_link')
  assert.equal(r.content[0].uri, 'http://h/dl/7/a.mp4?exp=1&sig=s')
  assert.equal(r.content[0].mimeType, 'video/mp4')
  assert.match(r.content[0].description, /2\.0 MB/)
})

test('catalog audit is read-only and passes the page cursor and decision filter', async () => {
  const result = await client.callTool({name:'motionbase_catalog_report',arguments:{run_id:9,after:5,limit:4,state:'moments'}})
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
  for (const n of ['motionbase_start_here', 'motionbase_catalog_backlog', 'motionbase_catalog_draft_run']) assert.ok(names.includes(n), n)
  assert.match(tools.find((t) => t.name === 'motionbase_start_here').description, /CALL THIS FIRST/)
})

test('start_here renders a compact numbered checklist and marks human steps', async () => {
  const r = await client.callTool({ name: 'motionbase_start_here', arguments: {} })
  assert.equal(r.content[0].text, '1. 5 videos are not cataloged. (tool: motionbase_catalog_draft_run)\n2. ASK THE HUMAN: Draft run #4 awaits approval. (to check progress: motionbase_catalog_report)')
  assert.equal(seen.at(-1).url, '/api/agent/v1/start-here')
})

test('backlog and draft_run call the catalog endpoints and drafts carry only given options', async () => {
  await client.callTool({ name: 'motionbase_catalog_backlog', arguments: {} })
  assert.deepEqual([seen.at(-1).method, seen.at(-1).url], ['GET', '/api/agent/v1/catalog/backlog'])
  const r = await client.callTool({ name: 'motionbase_catalog_draft_run', arguments: { limit: 20 } })
  assert.deepEqual([seen.at(-1).method, seen.at(-1).url], ['POST', '/api/agent/v1/catalog/draft'])
  assert.deepEqual(JSON.parse(seen.at(-1).body), { limit: 20 })
  assert.equal(JSON.parse(r.content[0].text).state, 'paused')
})
