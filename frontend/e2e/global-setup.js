// Seeds the throwaway e2e server: two tiny clips (so Inbox has files) and a tag category with long
// names (so filter dropdowns have something to overflow). Runs once, after the web servers are up.
import { spawnSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { API_URL, MEDIA_DIR } from '../playwright.config.js'

async function api(method, url, body) {
  const res = await fetch(API_URL + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${await res.text()}`)
  return res.json()
}

export default async function globalSetup() {
  mkdirSync(MEDIA_DIR, { recursive: true })
  for (const name of ['alpha-clip.mp4', 'bravo-clip.mp4']) {
    const out = path.join(MEDIA_DIR, name)
    if (existsSync(out)) continue
    const r = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', `testsrc=size=160x90:rate=10:duration=1`, '-pix_fmt', 'yuv420p', out])
    if (r.status !== 0) throw new Error('ffmpeg is required for the e2e tests: ' + r.stderr)
  }
  // The server's own startup scan may already be running (409); the wait below covers both.
  await api('POST', '/api/scan').catch((e) => { if (!/-> 409/.test(e.message)) throw e })
  // The scan runs in the background; wait until both clips are indexed.
  for (let i = 0; i < 50; i++) {
    const { total } = await api('GET', '/api/files?view=inbox&limit=10')
    if (total >= 2) break
    await new Promise((r) => setTimeout(r, 200))
  }

  const cat = await api('POST', '/api/categories', { name: 'Technique', selection: 'multi' })
  const long = 'An extremely long tag name that would overflow a narrow dropdown if it were not truncated properly'
  for (let i = 0; i < 12; i++) {
    await api('POST', '/api/tags', { category_id: cat.id, name: i === 0 ? long : `Tag number ${i}` })
  }
}
