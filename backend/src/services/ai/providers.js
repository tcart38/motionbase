// One request shape per provider family. Everything is plain fetch: no SDKs.
// images: [{ ms, jpeg: Buffer }]; video: { path, mime } (Gemini only). Returns { answer, usage }.
import { openAsBlob } from 'node:fs'
import { baseUrl } from './config.js'

// kind: auth | rate | offline stop the queue (nothing is wrong with the video); bad fails this video.
export class ProviderError extends Error {
  constructor(kind, message, retryMs) {
    super(message)
    this.kind = kind
    this.retryMs = retryMs
  }
}

export const hooks = { fetch: (...a) => fetch(...a), pollMs: 3000 }
const TIMEOUT = 20 * 60 * 1000

export const sendsVideo = (c) => c.provider === 'gemini'

// People paste http://server:11434; the OpenAI-style routes live under /v1.
function openaiBase(c) {
  const url = baseUrl(c)
  return new URL(url).pathname === '/' ? url + '/v1' : url
}

async function request(url, { signal, ...init } = {}) {
  let res
  try {
    res = await hooks.fetch(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT), ...(signal ? [signal] : [])]), redirect: 'error' })
  } catch (err) {
    if (signal?.aborted) throw err
    if (err.name === 'TimeoutError') throw new ProviderError('bad', 'The AI took longer than 20 minutes to answer.')
    throw new ProviderError('offline', `Could not reach the AI service (${err.cause?.code || err.message}).`)
  }
  if (res.ok) return res
  const raw = (await res.text().catch(() => '')).slice(0, 4000)
  let said = raw
  try {
    const j = JSON.parse(raw)
    said = j.error?.message || j.message || (typeof j.error === 'string' ? j.error : raw)
  } catch { /* plain text */ }
  said = String(said).replace(/\s+/g, ' ').slice(0, 300)
  if (res.status === 401 || res.status === 403) throw new ProviderError('auth', 'The AI service refused the API key: ' + said)
  if (res.status === 402 || /insufficient_quota|billing|credit balance/i.test(raw)) throw new ProviderError('auth', 'The AI account has no credit left: ' + said)
  if (res.status === 404) throw new ProviderError('auth', 'The AI service does not know this model or address: ' + said)
  if (res.status === 429 || res.status === 529) {
    const wait = Number(res.headers.get('retry-after'))
    throw new ProviderError('rate', 'The AI service asked MotionBase to slow down: ' + said, wait > 0 ? wait * 1000 : undefined)
  }
  if (res.status >= 500) throw new ProviderError('offline', `The AI service had a problem (${res.status}): ${said}`)
  throw new ProviderError('bad', `The AI service rejected this video (${res.status}): ${said}`)
}

const post = (url, headers, body, signal) =>
  request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal }).then((r) => r.json())

function parse(text) {
  const s = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/g, '')
  const from = s.indexOf('{'), to = s.lastIndexOf('}')
  try {
    const v = JSON.parse(s.slice(from, to + 1))
    if (v && typeof v === 'object') return v
  } catch { /* reported below */ }
  throw new ProviderError('bad', 'The AI did not answer in the format MotionBase needs. A larger model usually fixes this.')
}

const usageOf = (input, output) => ({
  ...(Number.isSafeInteger(input) && { input_tokens: input }),
  ...(Number.isSafeInteger(output) && { output_tokens: output }),
  ...(Number.isSafeInteger(input) && Number.isSafeInteger(output) && { total_tokens: input + output }),
})

const at = (ms) => `Frame at ${(ms / 1000).toFixed(2)} s:`

async function openai(c, key, { prompt, schema, images, signal }) {
  const content = [{ type: 'text', text: prompt }]
  for (const { ms, jpeg } of images)
    content.push({ type: 'text', text: at(ms) }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64') } })
  const send = (response_format) =>
    post(openaiBase(c) + '/chat/completions', key ? { Authorization: 'Bearer ' + key } : {}, { model: c.model, messages: [{ role: 'user', content }], ...(response_format && { response_format }) }, signal)
  let r
  try {
    r = await send({ type: 'json_schema', json_schema: { name: 'result', strict: true, schema } })
  } catch (err) {
    // Some local servers do not support schemas. The prompt also describes the format, so ask again without one.
    if (err.kind !== 'bad' || !/response_format|json_schema|schema|grammar/i.test(err.message)) throw err
    r = await send(null)
  }
  const choice = r.choices?.[0]
  if (choice?.message?.refusal) throw new ProviderError('bad', 'The AI declined this video: ' + String(choice.message.refusal).slice(0, 300))
  return { answer: parse(choice?.message?.content), usage: usageOf(r.usage?.prompt_tokens, r.usage?.completion_tokens) }
}

const claudeHeaders = (key) => ({ 'x-api-key': key, 'anthropic-version': '2026-10-21' })
async function anthropic(c, key, { prompt, schema, images, signal }) {
  const content = []
  for (const { ms, jpeg } of images)
    content.push({ type: 'text', text: at(ms) }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } })
  content.push({ type: 'text', text: prompt })
  const r = await post(baseUrl(c) + '/v1/messages', claudeHeaders(key), {
    model: c.model, max_tokens: 16000, messages: [{ role: 'user', content }], output_config: { format: { type: 'json_schema', schema } },
  }, signal)
  if (r.stop_reason === 'refusal') throw new ProviderError('bad', 'The AI declined this video.')
  const u = r.usage ?? {}
  return {
    answer: parse(r.content?.filter((b) => b.type === 'text').map((b) => b.text).join('')),
    usage: usageOf((u.input_tokens ?? NaN) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), u.output_tokens),
  }
}

const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason) }, { once: true })
  })

async function geminiUpload(c, key, { path, mime }, signal) {
  const base = baseUrl(c), headers = { 'x-goog-api-key': key }
  const blob = await openAsBlob(path, { type: mime })
  const start = await request(base + '/upload/v1beta/files', {
    method: 'POST', signal, body: JSON.stringify({ file: { display_name: 'motionbase-clip' } }),
    headers: { ...headers, 'Content-Type': 'application/json', 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(blob.size), 'X-Goog-Upload-Header-Content-Type': mime },
  })
  const url = start.headers.get('x-goog-upload-url')
  if (!url) throw new ProviderError('offline', 'Gemini did not accept the upload.')
  let { file } = await request(url, { method: 'POST', signal, body: blob, headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' } }).then((r) => r.json())
  const until = Date.now() + TIMEOUT
  while (file.state === 'PROCESSING' && Date.now() < until) {
    await pause(hooks.pollMs, signal)
    file = await request(`${base}/v1beta/${file.name}`, { headers, signal }).then((r) => r.json())
  }
  return file
}

async function gemini(c, key, { prompt, schema, images, video, signal }) {
  const base = baseUrl(c), headers = { 'x-goog-api-key': key }
  let file
  try {
    const input = images.map(({ jpeg }) => ({ type: 'image', data: jpeg.toString('base64'), mime_type: 'image/jpeg' }))
    if (video) {
      file = await geminiUpload(c, key, video, signal)
      if (file.state !== 'ACTIVE') throw new ProviderError('bad', 'Gemini could not read this video file.')
      input.push({ type: 'video', uri: file.uri, mime_type: video.mime, processing: { type: 'static', fps: video.fps } })
    }
    input.push({ type: 'text', text: prompt })
    const r = await post(base + '/v1beta/interactions', headers, {
      model: c.model, input, store: false, response_format: { type: 'text', mime_type: 'application/json', schema },
    }, signal)
    const text = (r.steps ?? []).filter((s) => s.type === 'model_output').flatMap((s) => s.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    return { answer: parse(text), usage: usageOf(r.usage?.total_input_tokens, r.usage?.total_output_tokens) }
  } finally {
    // Google deletes uploads after 48 hours anyway; do not leave a copy there longer than needed.
    if (file?.name) await request(`${base}/v1beta/${file.name}`, { method: 'DELETE', headers }).catch(() => {})
  }
}

export const ask = (c, key, job) => ({ gemini, anthropic, openai, local: openai })[c.provider](c, key, { images: [], ...job })

export async function listModels(c, key) {
  if (c.provider === 'gemini') {
    const r = await request(baseUrl(c) + '/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key } }).then((x) => x.json())
    return (r.models ?? []).map((m) => m.name.replace(/^models\//, ''))
  }
  const r = c.provider === 'anthropic'
    ? await request(baseUrl(c) + '/v1/models?limit=1000', { headers: claudeHeaders(key) }).then((x) => x.json())
    : await request(openaiBase(c) + '/models', { headers: key ? { Authorization: 'Bearer ' + key } : {} }).then((x) => x.json())
  return (r.data ?? []).map((m) => m.id)
}
