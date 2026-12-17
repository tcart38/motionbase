import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'

let ctx, H
before(async () => {
  ctx = await startTestServer()
  process.env.PORT = new URL(ctx.baseUrl).port // the MCP endpoint calls the Agent API on this server
  const t = (await ctx.post('/api/tokens', { name: 'mcp-http' })).data
  H = { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
})
after(() => ctx.close())

async function rpc(method, params, headers = H, id = 1) {
  const res = await fetch(`${ctx.baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })
  const raw = await res.text()
  const data = raw.startsWith('event:') || raw.includes('\ndata:') || raw.startsWith('data:')
    ? JSON.parse(raw.split('\n').find((l) => l.startsWith('data:')).slice(5))
    : raw ? JSON.parse(raw) : null
  return { status: res.status, data }
}

test('/mcp requires a valid bearer token', async () => {
  const { status } = await rpc('tools/list', {}, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' })
  assert.equal(status, 401)
  const bad = await rpc('tools/list', {}, { ...H, Authorization: 'Bearer nope' })
  assert.equal(bad.status, 401)
})

test('/mcp lists tools and runs one through the Agent API with the caller token', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  assert.equal(init.status, 200)
  const list = await rpc('tools/list', {}, H, 2)
  assert.ok(list.data.result.tools.some((t) => t.name === 'motionbase_status'))
  const call = await rpc('tools/call', { name: 'motionbase_status', arguments: {} }, H, 3)
  assert.ok(!call.data.result.isError, JSON.stringify(call.data))
  assert.match(call.data.result.content[0].text, /"agent": "mcp-http"/)
})

test('/mcp GET is not allowed (stateless)', async () => {
  const res = await fetch(`${ctx.baseUrl}/mcp`, { headers: H })
  assert.equal(res.status, 405)
})

test('video catalog: full download, dry run, policy review and selective undo', async () => {
  const { addFile } = await import('./helpers.js')
  const { execFileSync } = await import('node:child_process')
  const { hasFfmpeg } = await import('./helpers.js')
  const { db } = ctx
  const folder = db.prepare("INSERT INTO folders(name) VALUES('Pilot')").run().lastInsertRowid
  const file = addFile(ctx,'watch.mp4',{folder_id:folder,reviewed_at:'2025-01-01',duration:3})
  if (hasFfmpeg) execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc=size=160x90:rate=10:duration=3','-pix_fmt','yuv420p',ctx.mediaDir+'/watch.mp4'])
  addFile(ctx,'skip.jpg',{folder_id:folder,file_type:'image'})
  const cat = (await ctx.post('/api/categories',{name:'Animation'})).data.id
  const t = (await ctx.post('/api/tokens',{name:'cataloger',catalog_only:true})).data
  const headers = {...H, Authorization:'Bearer '+t.token}
  const tools = (await rpc('tools/list',{},headers)).data.result.tools
  assert(!tools.some(t=>t.name==='motionbase_update_files'))
  assert.equal((await ctx.post('/api/agent/v1/files/bulk',{},headers)).status,403)
  const call = async (name,args,fail=false) => {
    const r = (await rpc('tools/call',{name:'motionbase_catalog_'+name,arguments:args},headers)).data.result
    assert.equal(!!r.isError,fail,r.content[0].text)
    if (!fail) return name==='sequence' ? r.content : JSON.parse(r.content[0].text)
  }
  const run = (await ctx.post('/api/catalog',{scope:'folder',folder,name:'Test'})).data
  assert.equal(run.total,1)
  const next = () => call('next',{run_id:run.id})
  const video = await next()
  assert.equal(video.file_id,file)
  assert.equal((await next()).status,'waiting')
  const args = {lease:video.lease,model:'test',outcome:'done',watched_full_video:true,evidence:'test fixture',tags:[{category_id:cat,name:'Motion',confidence:0.92}],dry_run:true}
  await call('submit',args,true)
  const partial = await fetch(video.url,{headers:{Range:'bytes=0-0'}})
  assert.equal(partial.status,206)
  await partial.arrayBuffer()
  await call('submit',args,true)
  assert.equal((await (await fetch(video.url)).arrayBuffer()).byteLength,video.bytes)
  if (hasFfmpeg) {
    const frames = await call('sequence',{lease:video.lease,start:0,end:1,count:2})
    assert.equal(frames.filter(f=>f.type==='image' && Buffer.from(f.data,'base64')[0]===255).length,2)
  }
  await call('submit',{...args,watched_full_video:false},true)
  assert.equal((await call('submit',args)).state,'review')
  assert.equal((await call('submit',{...args,dry_run:false})).state,'review')
  assert.equal((await next()).status,'finished')
  const root = '/api/catalog/'+run.id
  assert.equal((await ctx.post(root+'/review/'+file,{approve:true})).status,200)
  assert.equal(db.prepare('SELECT count(*) n FROM file_tags WHERE file_id=?').get(file).n,1)
  db.prepare("UPDATE files SET notes='keep' WHERE id=?").run(file)
  assert.equal((await ctx.post(root+'/undo',{confirm:true})).status,200)
  assert.equal(db.prepare('SELECT notes FROM files WHERE id=?').get(file).notes,'keep')
  assert.equal(db.prepare('SELECT count(*) n FROM tags WHERE category_id=?').get(cat).n,0)
})

test('catalog-only report exposes the snapshot page without a lease or a claim', async () => {
  const {addFile}=await import('./helpers.js')
  const file=addFile(ctx,'audit.mp4')
  const run=(await ctx.post('/api/catalog',{name:'Audit',scope:'ids',file_ids:[file]})).data
  const t=(await ctx.post('/api/tokens',{name:'audit',catalog_only:true})).data
  const headers={...H,Authorization:'Bearer '+t.token}
  const audit=async()=>{
    const response=await rpc('tools/call',{name:'motionbase_catalog_report',arguments:{run_id:run.id}},headers)
    const result=response.data.result
    assert(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  assert.equal((await audit()).items[0].attempts,0)
  const claim=(await ctx.post('/api/agent/v1/catalog/next',{run_id:run.id,owner:'worker'},headers)).data
  const result=await audit()
  assert.equal(result.run.counts.watching,1)
  assert.equal(result.items[0].attempts,1)
  assert.equal(result.audit.reconciled,false)
  assert(!JSON.stringify(result).includes(claim.lease))
  assert(!('token_id' in result.items[0]))
  assert.equal((await ctx.post('/api/agent/v1/catalog/'+run.id+'/undo',{confirm:true},headers)).status,403)
})

test('MCP links respect TRUST_PROXY and PUBLIC_URL', async () => {
  const { addFile } = await import('./helpers.js')
  const id = addFile(ctx, 'origin.mp4')
  const origin = async (host) => {
    const r = await rpc('tools/call', { name: 'motionbase_get_file_url', arguments: { id } },
      { ...H, 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https' })
    return new URL(r.data.result.content[0].uri).origin
  }
  try {
    assert.equal(await origin('spoof.example'), ctx.baseUrl)
    process.env.TRUST_PROXY = '1'
    assert.equal(await origin('files.example'), 'https://files.example')
    assert.equal(await origin('bad host/x'), ctx.baseUrl.replace('http:', 'https:'))
    process.env.PUBLIC_URL = 'https://mb.example/'
    assert.equal(await origin('files.example'), 'https://mb.example')
  } finally { delete process.env.PUBLIC_URL; delete process.env.TRUST_PROXY }
})

test('Library, agent and MCP search find words unique to AI and accepted Moment descriptions', async () => {
  const { addFile } = await import('./helpers.js')
  const id = addFile(ctx, 'search.mp4', { description: 'Original caption' })
  const run = (await ctx.post('/api/catalog', { name: 'Search', scope: 'ids', file_ids: [id] })).data
  const tool = async (name, args) => {
    const { result } = (await rpc('tools/call', { name: 'motionbase_' + name, arguments: args })).data
    assert(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const { lease, url } = await tool('catalog_next', { run_id: run.id })
  await (await fetch(url)).arrayBuffer()
  const category_id = ctx.db.prepare("SELECT id FROM tag_categories WHERE name='Brand'").get().id
  const args = { lease, dry_run: true, model: 'fixture', outcome: 'review', watched_full_video: true,
    evidence: '1s motion', ai_description: 'A kaleidoscopic spin', tags: [] }
  const bad = (await rpc('tools/call', { name: 'motionbase_catalog_submit', arguments: {
    ...args, tags: [{ category_id, name: '   ', confidence: 1 }],
  } })).data.result
  assert(bad.isError)
  assert.match(bad.content[0].text, /400: tags\[0\].name/)
  const { preview_hash } = await tool('catalog_submit', args)
  await tool('catalog_submit', { ...args, dry_run: false, preview_hash })
  assert.equal((await tool('list_files', { search: 'kaleidoscopic' })).total, 0)
  assert.equal((await ctx.post('/api/catalog/' + run.id + '/review/' + id, { approve: true })).status, 200)
  const file = (await ctx.get('/api/files/' + id)).data
  assert.equal(file.ai_description, args.ai_description)
  assert.equal(file.description, 'Original caption')
  await ctx.api('PUT', '/api/settings', { moments_enabled: true, moments_auto_accept: false })
  const moment = await ctx.post('/api/files/' + id + '/moments', {
    start_ms: 100, end_ms: 900, title: 'Shift', description: 'A lenticular effect',
  })
  assert.equal(moment.status, 201)
  for (const search of ['kaleidoscopic', 'lenticular']) {
    for (const path of ['/api/files', '/api/agent/v1/files'])
      assert.deepEqual((await ctx.get(path + '?search=' + search, H)).data.files.map((f) => f.id), [id])
    assert.deepEqual((await tool('list_files', { search })).files.map((f) => f.id), [id])
  }
  assert.equal((await tool('search_moments', { q: 'lenticular' })).files[0].file_id, id)
})

test('targeted saved decision recovery checks owner and token without claiming a different clip', async () => {
  const { addFile } = await import('./helpers.js')
  const file_ids = ['earlier.mp4', 'pending.mp4'].map((name) => addFile(ctx, name))
  const { id: run_id } = (await ctx.post('/api/catalog', { name: 'Recovery', scope: 'ids', file_ids })).data
  const next = async (args, headers = H) => {
    const { result } = (await rpc('tools/call', { name: 'motionbase_catalog_next', arguments: { run_id, ...args } }, headers)).data
    return result.isError ? result.content[0].text : JSON.parse(result.content[0].text)
  }
  const first = await next({ owner: 'first' })
  const saved = await next({ owner: 'second' })
  ctx.db.prepare('UPDATE catalog_items SET expires=0 WHERE run_id=?').run(run_id)
  const target = { recover: true, owner: 'second', recover_file_id: saved.file_id }
  assert.match(await next({ ...target, owner: 'first' }), /409/)
  const { token } = (await ctx.post('/api/tokens', { name: 'different', catalog_only: true })).data
  assert.match(await next(target, { ...H, Authorization: 'Bearer ' + token }), /409/)
  const recovered = await next(target)
  assert.equal(recovered.file_id, saved.file_id)
  assert.notEqual(recovered.lease, saved.lease)
  assert.equal(ctx.db.prepare('SELECT attempts FROM catalog_items WHERE run_id=? AND file_id=?').get(run_id, first.file_id).attempts, 1)
})
