import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'path'
import { startTestServer } from './helpers.js'

let t
before(async () => { t = await startTestServer() })
after(async () => { await t.close?.() })

test('applyImportMeta stores post details as fields, fills only empty ones and leaves notes alone', async () => {
  const { applyImportMeta } = await import('../src/services/import/importMeta.js')
  const ins = (name, notes, uploader) => t.db.prepare("INSERT INTO files (filepath, filename, file_type, notes, uploader_name) VALUES (?, ?, 'video', ?, ?)")
    .run(path.join(t.mediaDir, name), name, notes, uploader).lastInsertRowid
  const row = (id) => ({ ...t.db.prepare('SELECT notes, uploader_name, source_url, description, source_posted_at FROM files WHERE id=?').get(id) })
  const a = ins('a.mp4', null, null)
  const b = ins('b.mp4', 'my own notes', 'Kept')
  applyImportMeta(t.db, a, { uploader: 'Ann', description: 'Hello', webpage_url: 'https://x.test/p', upload_date: '20250102' })
  applyImportMeta(t.db, b, { uploader: 'Bob', title: 'T' })
  assert.deepEqual(row(a), { notes: null, uploader_name: 'Ann', source_url: 'https://x.test/p', description: 'Hello', source_posted_at: '2025-01-02' })
  assert.deepEqual(row(b), { notes: 'my own notes', uploader_name: 'Kept', source_url: null, description: 'T', source_posted_at: null })
})

test('LinkedIn: author, date and full caption come from page JSON-LD (VideoObject.creator)', async () => {
  const { enrichLinkedIn, authorFromLinkedInTitle } = await import('../src/services/import/importMeta.js')
  const ld = { '@type': 'VideoObject', uploadDate: '2026-11-09T14:30:56.520Z', description: 'Full caption here.', creator: { name: 'Marina K', url: 'https://www.linkedin.com/in/marina' } }
  const html = `<html><script type="application/ld+json">${JSON.stringify(ld)}</script></html>`
  const info = await enrichLinkedIn(
    { extractor_key: 'LinkedIn', webpage_url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', title: 'x', description: 'Full… | 3 comments on LinkedIn' },
    async () => new Response(html),
  )
  assert.equal(info.uploader, 'Marina K')
  assert.equal(info.description, 'Full caption here.')
  assert.equal(new Date(info.timestamp * 1000).toISOString().slice(0, 10), '2026-11-09')

  // offline: falls back to the title
  const offline = await enrichLinkedIn(
    { extractor_key: 'LinkedIn', webpage_url: 'https://www.linkedin.com/feed/update/x/', title: 'Quick recap. | Marina Kondratenko | 31 comments' },
    async () => { throw new Error('offline') },
  )
  assert.equal(offline.uploader, 'Marina Kondratenko')
  assert.equal(authorFromLinkedInTitle('John Szebegyinszki | Vucko | 21 likes · 1 comment | LinkedIn'), 'John Szebegyinszki')
  assert.equal(authorFromLinkedInTitle('Just a title'), '')
})
