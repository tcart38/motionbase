import { createHash } from 'crypto'
import { createReadStream, createWriteStream, promises as fs } from 'fs'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import { spawn } from 'child_process'
import path from 'path'
import { importFetch, readImportPage } from './importNetwork.js'

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const MAX_BYTES = 600 * 1024 * 1024

export function isLinkedInUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h === 'lnkd.in' || h === 'linkedin.com' || h.endsWith('.linkedin.com')
  } catch { return false }
}

const unescapeHtml = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : [])
// One video is served in several renditions under the same asset id, so compare by that when there is one.
const urlKey = (u) => { try { const x = new URL(u); return /\/(?:vid|image)\/v2\/([^/]+)\//.exec(x.pathname)?.[1] ?? x.origin + x.pathname } catch { return u } }

// Outermost <tag> elements whose opening tag matches, allowing for nesting.
function elements(html, tag, opening) {
  const found = []
  let depth = 0, start = 0
  for (const m of html.matchAll(new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi'))) {
    if (!depth) {
      if (!m[1] && opening.test(m[0])) { depth = 1; start = m.index }
    } else if (!(depth += m[1] ? -1 : 1)) found.push(html.slice(start, m.index + m[0].length))
  }
  return found
}

/**
 * The part of the page that is the requested post. A logged-out post page goes on to list other posts
 * ("more from this author", recommendations), each in its own <article data-activity-urn>, and comments.
 * Returns null when the page has no such card.
 */
function ownPost(html, url) {
  const cards = elements(html, 'article', /data-activity-urn=/)
  const ids = String(url ?? '').match(/\d{10,}/g) ?? []
  const card = cards.find((c) => ids.some((id) => c.slice(0, c.indexOf('>')).includes(id))) ?? cards[0]
  if (!card) return null
  return elements(card, 'section', /class="comment[\s"]/).reduce((rest, comment) => rest.replace(comment, ''), card)
}

/**
 * The post's own downloadable media, in page order, plus its details.
 * yt-dlp's LinkedIn extractor only understands a post with exactly one <video>, so posts with
 * several videos or animated GIFs fail ("Unable to extract video"). The logged-out page exposes
 * them as <video data-sources> tags and as JSON-LD (VideoObject.contentUrl / SocialMediaPosting.image).
 * Returns { items: [{ url, kind: 'video'|'image' }], scoped, post: { author, author_url, date, description, source, postId } }.
 */
export function extractLinkedInPost(html, url) {
  const items = []
  const seen = new Set()
  const add = (url, kind) => {
    if (!url || !/^https?:\/\//i.test(url)) return
    const k = urlKey(url)
    if (seen.has(k)) return
    seen.add(k)
    items.push({ url, kind })
  }
  const post = {}

  const own = ownPost(String(html), url)
  let tags = [...(own ?? String(html)).matchAll(/<video\b[^>]*>/gi)]
  // Without a post card, several players cannot be told apart from other posts' videos: trust only the JSON-LD.
  if (!own && tags.length > 1) tags = []
  for (const m of tags) {
    const tag = m[0]
    const ds = /data-sources="([^"]*)"/i.exec(tag)
    if (ds) {
      try {
        const sources = JSON.parse(unescapeHtml(ds[1]))
        const best = asArray(sources).find((s) => /mp4/i.test(s.type || '') || /\.mp4/i.test(s.src || '')) || asArray(sources)[0]
        if (best?.src) add(unescapeHtml(best.src), 'video')
      } catch { /* ignore */ }
    }
    const src = /\ssrc="([^"]+)"/i.exec(tag)
    if (src) add(unescapeHtml(src[1]), 'video')
  }

  const nodes = []
  for (const m of String(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { for (const n of asArray(JSON.parse(m[1]))) nodes.push(...(n['@graph'] ? asArray(n['@graph']) : [n])) } catch { /* ignore */ }
  }
  for (const n of nodes) {
    if (!['VideoObject', 'SocialMediaPosting', 'Article'].includes(n?.['@type'])) continue
    const who = asArray(n.creator || n.author)[0]
    if (who?.name && !post.author) { post.author = who.name; if (who.url) post.author_url = who.url }
    if (!post.date && (n.uploadDate || n.datePublished)) post.date = n.uploadDate || n.datePublished
    if (!post.description && (n.articleBody || n.description || n.headline)) post.description = n.articleBody || n.description || n.headline
    if (!post.source && typeof n['@id'] === 'string' && /^https?:/.test(n['@id'])) post.source = n['@id']
    if (n.contentUrl) add(n.contentUrl, 'video')
    for (const v of asArray(n.video)) add(v?.contentUrl || v?.url, 'video')
  }
  for (const n of nodes) {
    if (n?.['@type'] !== 'SocialMediaPosting' && n?.['@type'] !== 'Article') continue
    for (const im of asArray(n.image)) add(typeof im === 'string' ? im : im?.url, 'image')
  }

  const og = /property="og:url"\s+content="([^"]+)"/i.exec(html)
  if (!post.source && og) post.source = unescapeHtml(og[1])
  const idm = /(?:activity|ugcPost|share)[-:](\d{10,})/.exec(post.source || '') || /urn:li:(?:activity|ugcPost|share):(\d{10,})/.exec(html)
  post.postId = idm ? idm[1] : null
  return { items, post, scoped: !!own }
}

const safeName = (s, max = 80) => String(s || '')
  .replace(/https?:\/\/\S+/g, '').replace(/#\S+/g, '').replace(/[\\/:*?"<>|%\x00-\x1f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max).trim()

export async function fetchPage(url, fetchImpl, signal) {
  const timeout = AbortSignal.timeout(30000)
  const { res, finalUrl } = await importFetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, fetchImpl)
  if (!res.ok) throw new Error(`LinkedIn returned ${res.status}`)
  return { finalUrl, html: await readImportPage(res) }
}

function convertGifToMp4(src, dest) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', src, '-movflags', '+faststart', '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-an', dest])
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited ${code}`))))
  })
}

/**
 * Download every video / animated GIF of a LinkedIn post into mediaDir. GIFs become MP4 so they get a
 * thumbnail, duration and frame stepping like any other clip (the GIF is kept if ffmpeg is unavailable).
 * Keep a standalone image but skip stills in multi-item posts. Returns [{ filename, n }] with a `failed` count for the files written.
 */
export async function downloadLinkedInItems({ items, post, finalUrl, mediaDir, tmpDir, only, send = () => {}, fetchImpl, signal, convert = convertGifToMp4 }) {
  await fs.mkdir(tmpDir, { recursive: true })
  const total = items.length
  const label = safeName(post.description, 70) || (post.author ? `LinkedIn post by ${safeName(post.author, 40)}` : 'LinkedIn post')
  const idPart = post.postId || String(Date.now())
  const out = []
  out.failed = 0
  const hashes = new Set()
  let skipped = 0
  for (let i = 0; i < items.length; i++) {
    const n = i + 1
    if (only && !only.includes(n)) continue
    const tmp = path.join(tmpDir, `${idPart}-${n}.part`)
    try {
      send(`Downloading item ${n} of ${total}…`)
      signal?.throwIfAborted()
      const timeout = AbortSignal.timeout(180000)
      const { res } = await importFetch(items[i].url, { headers: { 'User-Agent': UA, Referer: 'https://www.linkedin.com/' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, fetchImpl)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
      const isGif = type === 'image/gif'
      const isVideo = type.startsWith('video/') || type === 'application/octet-stream' && items[i].kind === 'video'
      const still = total === 1 && items[i].kind === 'image' && /^image\/(jpeg|png|webp|bmp|tiff)$/.exec(type)
      if (!isGif && !isVideo && !still) { skipped++; send(`Skipped item ${n} (a still image)`); continue }
      const len = Number(res.headers.get('content-length') || 0)
      if (len > MAX_BYTES) throw new Error('file is larger than 600 MB')
      await pipeline(Readable.fromWeb(res.body), async function* (source) {
        let size = 0
        for await (const chunk of source) {
          size += chunk.length
          if (size > MAX_BYTES) throw new Error('file is larger than 600 MB')
          yield chunk
        }
      }, createWriteStream(tmp))
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(tmp)) hash.update(chunk)
      const digest = hash.digest('hex')
      if (hashes.has(digest)) { await fs.rm(tmp, { force: true }); send(`Skipped item ${n} (same file as an earlier one)`); continue }
      hashes.add(digest)

      const stem = `[${idPart}${total > 1 ? `-${n}` : ''}] ${label}${total > 1 ? ` (${n} of ${total})` : ''}`
      let ext = still ? `.${still[1]}` : isGif ? '.gif' : '.mp4'
      let finalName = stem + ext
      if (isGif) {
        try {
          const mp4 = tmp + '.mp4'
          await convert(tmp, mp4)
          await fs.rm(tmp, { force: true })
          await fs.rename(mp4, tmp)
          ext = '.mp4'; finalName = stem + ext
        } catch (err) {
          send(`Could not convert item ${n} to MP4 (${err.message}); keeping the GIF`)
        }
      }
      await fs.rename(tmp, path.join(mediaDir, finalName)).catch(async () => {
        await fs.copyFile(tmp, path.join(mediaDir, finalName)); await fs.rm(tmp, { force: true })
      })
      out.push({ filename: finalName, n })
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {})
      signal?.throwIfAborted()
      out.failed++
      send(`Item ${n} failed: ${err.message}`)
    }
  }
  if (skipped) send(`${skipped} still image${skipped === 1 ? '' : 's'} skipped (MotionBase imports videos and animated GIFs)`)
  return out
}
