import { importFetch, readImportPage } from './importNetwork.js'

const clean = (v) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim() : '')

function formatDate(info) {
  if (/^\d{8}$/.test(info.upload_date || '')) {
    const d = info.upload_date
    return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`
  }
  if (Number.isFinite(info.timestamp)) return new Date(info.timestamp * 1000).toISOString().slice(0, 10)
  return ''
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const isLinkedIn = (info) => /(^|\.)linkedin\.com$/i.test(hostOf(info.webpage_url || info.original_url)) || info.extractor_key === 'LinkedIn'
function hostOf(u) { try { return new URL(u).hostname } catch { return '' } }

/** Pull the VideoObject / SocialMediaPosting JSON-LD out of a LinkedIn post page. */
export function parseLinkedInPage(html) {
  const out = {}
  const blocks = [...String(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  for (const m of blocks) {
    let d
    try { d = JSON.parse(m[1]) } catch { continue }
    for (const node of Array.isArray(d) ? d : [d]) {
      if (!node || !['VideoObject', 'SocialMediaPosting', 'Article'].includes(node['@type'])) continue
      const who = node.creator || node.author
      const person = Array.isArray(who) ? who[0] : who
      if (person?.name) { out.uploader = person.name; if (person.url) out.uploader_url = person.url }
      if (node.uploadDate || node.datePublished) out.date = node.uploadDate || node.datePublished
      if (node.description || node.articleBody || node.headline) out.description = node.description || node.articleBody || node.headline
      return out
    }
  }
  return out
}

/** Last-resort author guess from LinkedIn page titles like "<caption> | <Author> | 31 comments" or "<Author> | <caption> | 21 likes | LinkedIn". */
export function authorFromLinkedInTitle(title) {
  if (!title) return ''
  const parts = String(title).split(' | ').map((x) => x.trim()).filter(Boolean)
  const hadSuffix = /^LinkedIn$/i.test(parts[parts.length - 1] || '')
  const core = parts.filter((x) => !/^LinkedIn$/i.test(x) && !/^\d[\d.,]*[KkMm]?\s+(likes?|comments?|reactions?)/i.test(x))
  if (core.length < 2) return ''
  return hadSuffix ? core[0] : core[core.length - 1]
}

/**
 * yt-dlp's LinkedIn extractor only reads JSON-LD of type SocialMediaPosting, but LinkedIn now serves a
 * VideoObject whose author is `creator`, so uploader and date come back empty and the description is a
 * truncated og:description. Fill those gaps from the page itself, then from the title.
 */
export async function enrichLinkedIn(info, fetchImpl, signal) {
  if (!isLinkedIn(info)) return info
  const out = { ...info }
  const url = info.webpage_url || info.original_url
  try {
    const timeout = AbortSignal.timeout(20000)
    const { res } = await importFetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, fetchImpl)
    if (res.ok) {
      const page = parseLinkedInPage(await readImportPage(res))
      if (!clean(out.uploader) && page.uploader) { out.uploader = page.uploader; if (!out.uploader_url && page.uploader_url) out.uploader_url = page.uploader_url }
      if (!out.upload_date && !Number.isFinite(out.timestamp) && page.date) {
        const t = Date.parse(page.date)
        if (!Number.isNaN(t)) out.timestamp = t / 1000
      }
      // The page's description is the full caption; og:description is a snippet ending in "… on LinkedIn".
      if (page.description && (!clean(out.description) || page.description.length >= clean(out.description).length || /on LinkedIn$/.test(clean(out.description)))) {
        out.description = page.description
      }
    }
  } catch { /* offline / blocked: fall through to the title */ }
  if (!clean(out.uploader)) {
    const guess = authorFromLinkedInTitle(out.title)
    if (guess) out.uploader = guess
  }
  return out
}

/**
 * Save what the site said about a post on the file, shown in the player's Info tab (never in notes).
 * Fills empty fields only.
 */
export function applyImportMeta(db, fileId, info = {}) {
  const uploader = clean(info.uploader) || clean(info.channel) || clean(info.creator) || clean(info.uploader_id)
  db.prepare(`UPDATE files SET uploader_name = COALESCE(NULLIF(uploader_name, ''), ?), source_url = COALESCE(NULLIF(source_url, ''), ?),
    description = COALESCE(NULLIF(description, ''), ?), source_posted_at = COALESCE(source_posted_at, ?) WHERE id = ?`).run(
    uploader.slice(0, 200) || null,
    clean(info.webpage_url) || clean(info.original_url) || null,
    (clean(info.description) || clean(info.title)).slice(0, 20000) || null,
    formatDate(info) || null,
    fileId,
  )
}
