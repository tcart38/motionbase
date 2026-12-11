import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { timingSafeEqual } from 'crypto'
import { getDb } from '../db/index.js'
import { getScanState, runScanAndWait } from '../services/scanner.js'
import { startUrlImport, startFolderImport, getJob, listJobs } from '../services/importer.js'

const execFileAsync = promisify(execFile)

const MAX_PAGE = 200
const MAX_BATCH = 100

const json = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] })
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] })

// ── helpers ──────────────────────────────────────────────────────────────────

function tagsForFiles(db, ids) {
  const map = {}
  if (!ids.length) return map
  const rows = db.prepare(`
    SELECT ft.file_id, c.name AS category, t.name AS tag
    FROM file_tags ft
    JOIN tags t ON t.id = ft.tag_id
    JOIN tag_categories c ON c.id = t.category_id
    WHERE ft.file_id IN (${ids.map(() => '?').join(',')})
    ORDER BY c.name, t.name
  `).all(...ids)
  for (const r of rows) (map[r.file_id] = map[r.file_id] || []).push(`${r.category}/${r.tag}`)
  return map
}

function present(row, tags) {
  return {
    id: row.id,
    filename: row.filename,
    path: row.filepath,
    type: row.file_type,
    duration_s: row.duration != null ? Math.round(row.duration * 10) / 10 : null,
    resolution: row.width ? `${row.width}x${row.height}` : null,
    aspect_ratio: row.aspect_ratio,
    fps: row.fps,
    size_bytes: row.file_size,
    source_url: row.source_url,
    notes: row.notes,
    favorite: !!row.is_favorite,
    needs_review: !!row.needs_tagging,
    missing: !!row.is_missing,
    date_added: row.date_added,
    tags,
  }
}

function splitSpec(spec) {
  const i = String(spec).indexOf('/')
  if (i < 1 || i === spec.length - 1) return null
  return { category: spec.slice(0, i).trim(), tag: spec.slice(i + 1).trim() }
}

// Case-insensitive get-or-create so "nike" and "Nike" never become two tags.
function resolveTag(db, spec, { create }) {
  const parts = splitSpec(spec)
  if (!parts || !parts.category || !parts.tag) throw new Error(`Invalid tag "${spec}" — use "Category/Tag"`)
  let cat = db.prepare('SELECT * FROM tag_categories WHERE name = ? COLLATE NOCASE').get(parts.category)
  if (!cat) {
    if (!create) throw new Error(`Category "${parts.category}" does not exist`)
    const { lastInsertRowid } = db.prepare('INSERT INTO tag_categories (name, is_system) VALUES (?, 0)').run(parts.category)
    cat = db.prepare('SELECT * FROM tag_categories WHERE id = ?').get(lastInsertRowid)
  }
  let tag = db.prepare('SELECT * FROM tags WHERE category_id = ? AND name = ? COLLATE NOCASE').get(cat.id, parts.tag)
  if (!tag) {
    if (cat.is_system) throw new Error(`"${cat.name}" is an automatic category; tag "${parts.tag}" does not exist and cannot be created`)
    if (!create) throw new Error(`Tag "${cat.name}/${parts.tag}" does not exist`)
    const { lastInsertRowid } = db.prepare('INSERT INTO tags (category_id, name) VALUES (?, ?)').run(cat.id, parts.tag)
    tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(lastInsertRowid)
  }
  return { ...tag, category_name: cat.name, is_system: cat.is_system }
}

async function frameSheet(file, count) {
  const tmp = path.join(os.tmpdir(), `mb-sheet-${process.pid}-${file.id}-${Date.now()}.jpg`)
  try {
    if (file.file_type === 'image' || !file.duration) {
      await execFileAsync('ffmpeg', ['-v', 'error', '-i', file.filepath, '-vf', 'scale=640:-2', '-frames:v', '1', '-y', tmp])
    } else {
      const cols = count <= 1 ? 1 : count <= 4 ? 2 : 3
      const rows = Math.ceil(count / cols)
      const w = cols === 1 ? 640 : cols === 2 ? 480 : 360
      // Sample `count` frames evenly across the clip, skipping the very first/last instants
      const step = file.duration / (count + 1)
      const vf = `fps=1/${Math.max(step, 0.01)}:start_time=${step / 2},scale=${w}:-2,tile=${cols}x${rows}`
      await execFileAsync('ffmpeg', ['-v', 'error', '-i', file.filepath, '-vf', vf, '-frames:v', '1', '-y', tmp])
    }
    return (await fs.readFile(tmp)).toString('base64')
  } finally {
    fs.unlink(tmp).catch(() => {})
  }
}

// ── server ───────────────────────────────────────────────────────────────────

export function createMcpServer() {
  const server = new McpServer({ name: 'motionbase', version: '1.0.0' }, {
    instructions:
      'MotionBase is a library of motion/graphic-design reference videos and images. ' +
      'Workflow for bulk work: (1) import with import_urls / import_folder (they run in the background; poll get_import_job), ' +
      '(2) list_taxonomy to learn existing tags, (3) list_files with status="needs_review" in pages, ' +
      '(4) get_previews to look at items, (5) apply_tags in batches — it also marks items reviewed. ' +
      'Tags are written "Category/Tag" (e.g. "Brand/Nike"). Matching is case-insensitive; missing tags are created. ' +
      'Prefer reusing existing tags over inventing near-duplicates.',
  })

  server.registerTool('library_stats', {
    description: 'Counts for the library: total, needs review, untagged, missing, plus scan state. Use to track progress.',
    inputSchema: {},
  }, async () => {
    const db = getDb()
    const c = (w) => db.prepare(`SELECT COUNT(*) n FROM files WHERE is_missing = 0 ${w}`).get().n
    return json({
      total: c(''),
      needs_review: c('AND needs_tagging = 1'),
      untagged: c(`AND NOT EXISTS (SELECT 1 FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories k ON k.id = t.category_id WHERE ft.file_id = files.id AND k.is_system = 0)`),
      missing: db.prepare('SELECT COUNT(*) n FROM files WHERE is_missing = 1').get().n,
      scan: getScanState(),
    })
  })

  server.registerTool('scan_library', {
    description: 'Index any new files in the media folder now and wait for it to finish. Returns added/missing/restored counts and per-file errors.',
    inputSchema: {},
  }, async () => json(await runScanAndWait()))

  server.registerTool('import_urls', {
    description:
      'Download videos from URLs (anything yt-dlp supports: YouTube, Vimeo, Instagram, direct links…) into the library. ' +
      'Runs in the background, one at a time. Returns a job id; poll get_import_job. ' +
      'Duplicates are detected by source URL, so re-submitting the whole list after a failure or restart is safe.',
    inputSchema: { urls: z.array(z.string()).min(1).max(500) },
  }, async ({ urls }) => json(startUrlImport(urls)))

  server.registerTool('import_folder', {
    description:
      'Import all videos/images from a folder on the MotionBase SERVER\'s filesystem (in Docker: a path mounted into the container). ' +
      'If the folder is already inside the media folder it is just indexed; otherwise files are copied into media/imports/<folder-name>/ ' +
      '(skipping files that already exist there with the same size). Runs in the background; poll get_import_job.',
    inputSchema: {
      path: z.string().describe('Absolute folder path as seen by the server'),
      mode: z.enum(['copy', 'link']).default('copy').describe('"link" hard-links when on the same filesystem (no extra disk space), else copies'),
    },
  }, async ({ path: folder, mode }) => {
    try { return json(await startFolderImport(folder, { mode })) } catch (e) { return fail(e.message) }
  })

  server.registerTool('get_import_job', {
    description: 'Status of an import job with per-item results (pending/downloading/imported/copied/duplicate/failed + error). Omit job_id to list recent jobs.',
    inputSchema: { job_id: z.string().optional(), only_problems: z.boolean().default(false).describe('Only include failed items') },
  }, async ({ job_id, only_problems }) => {
    if (!job_id) return json(listJobs())
    const job = getJob(job_id)
    if (!job) return fail(`No such job "${job_id}" (jobs are kept in memory and lost on restart; re-submit — imports are idempotent)`)
    if (only_problems) job.items = job.items.filter((i) => i.status === 'failed')
    return json(job)
  })

  server.registerTool('list_taxonomy', {
    description: 'All tag categories and their tags with usage counts. Read this before tagging so you reuse existing tags.',
    inputSchema: {},
  }, async () => {
    const db = getDb()
    const rows = db.prepare(`
      SELECT c.name AS category, c.is_system, t.name AS tag, COUNT(ft.file_id) AS files
      FROM tag_categories c
      LEFT JOIN tags t ON t.category_id = c.id
      LEFT JOIN file_tags ft ON ft.tag_id = t.id
      GROUP BY c.id, t.id ORDER BY c.name, t.name
    `).all()
    const out = {}
    for (const r of rows) {
      out[r.category] = out[r.category] || { automatic: !!r.is_system, tags: [] }
      if (r.tag) out[r.category].tags.push({ tag: r.tag, files: r.files })
    }
    return json(out)
  })

  server.registerTool('create_tags', {
    description: 'Create tags (and their categories) ahead of time. Each entry is "Category/Tag". Existing ones are left alone (case-insensitive).',
    inputSchema: { tags: z.array(z.string()).min(1).max(500) },
  }, async ({ tags }) => {
    const db = getDb()
    const created = []; const existing = []; const errors = []
    for (const spec of tags) {
      try {
        const before = splitSpec(spec) && db.prepare(
          'SELECT 1 FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE c.name = ? COLLATE NOCASE AND t.name = ? COLLATE NOCASE'
        ).get(splitSpec(spec).category, splitSpec(spec).tag)
        const t = resolveTag(db, spec, { create: true })
        ;(before ? existing : created).push(`${t.category_name}/${t.name}`)
      } catch (e) { errors.push({ tag: spec, error: e.message }) }
    }
    return json({ created, existing, errors })
  })

  server.registerTool('list_files', {
    description:
      'List files compactly (metadata, notes, current tags). Paginate with after_id: pass the previous next_after_id. ' +
      'Ordered by id ascending so paging stays stable while you tag/review items. ' +
      'status: needs_review = still in the Inbox; untagged = no non-automatic tags; all.',
    inputSchema: {
      status: z.enum(['needs_review', 'untagged', 'all']).default('needs_review'),
      search: z.string().optional().describe('Substring of filename or notes'),
      tag: z.string().optional().describe('Only files with this "Category/Tag"'),
      after_id: z.number().int().default(0),
      limit: z.number().int().min(1).max(MAX_PAGE).default(50),
    },
  }, async ({ status, search, tag, after_id, limit }) => {
    const db = getDb()
    const where = ['f.is_missing = 0', 'f.id > ?']
    const params = [after_id]
    if (status === 'needs_review') where.push('f.needs_tagging = 1')
    if (status === 'untagged') where.push(`NOT EXISTS (SELECT 1 FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories k ON k.id = t.category_id WHERE ft.file_id = f.id AND k.is_system = 0)`)
    if (search?.trim()) { where.push('(f.filename LIKE ? OR f.notes LIKE ?)'); params.push(`%${search.trim()}%`, `%${search.trim()}%`) }
    if (tag) {
      let t
      try { t = resolveTag(db, tag, { create: false }) } catch (e) { return fail(e.message) }
      where.push('EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id AND ft.tag_id = ?)'); params.push(t.id)
    }
    const w = where.join(' AND ')
    const remaining = db.prepare(`SELECT COUNT(*) n FROM files f WHERE ${w}`).get(...params).n
    const rows = db.prepare(`SELECT f.* FROM files f WHERE ${w} ORDER BY f.id LIMIT ?`).all(...params, limit)
    const tags = tagsForFiles(db, rows.map((r) => r.id))
    return json({
      files: rows.map((r) => present(r, tags[r.id] || [])),
      remaining_after_this_page: Math.max(0, remaining - rows.length),
      next_after_id: rows.length ? rows[rows.length - 1].id : null,
    })
  })

  server.registerTool('get_file', {
    description: 'Full details for one file.',
    inputSchema: { file_id: z.number().int() },
  }, async ({ file_id }) => {
    const db = getDb()
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(file_id)
    if (!row) return fail(`File ${file_id} not found`)
    return json(present(row, tagsForFiles(db, [file_id])[file_id] || []))
  })

  server.registerTool('get_previews', {
    description:
      'See what files look like. Returns one image per file (a tiled contact sheet of evenly spaced frames for videos; the picture itself for images), ' +
      'each preceded by a text label with its id and filename. Up to 8 files per call. ' +
      'frames=1 gives a single small frame (cheapest); 4 or 6 gives a contact sheet for motion/context.',
    inputSchema: {
      file_ids: z.array(z.number().int()).min(1).max(8),
      frames: z.number().int().min(1).max(9).default(4),
    },
  }, async ({ file_ids, frames }) => {
    const db = getDb()
    const content = []
    for (const id of file_ids) {
      const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
      if (!f) { content.push({ type: 'text', text: `#${id}: not found` }); continue }
      const label = `#${f.id} ${f.filename}` + (f.duration ? ` (${Math.round(f.duration)}s, ${f.width}x${f.height})` : '')
      try {
        content.push({ type: 'text', text: label })
        content.push({ type: 'image', data: await frameSheet(f, frames), mimeType: 'image/jpeg' })
      } catch (e) {
        content.push({ type: 'text', text: `#${id}: could not render preview (${e.message.split('\n')[0]})` })
      }
    }
    return { content }
  })

  server.registerTool('apply_tags', {
    description:
      `Tag, annotate and/or mark reviewed up to ${MAX_BATCH} files in one call. Each item is applied independently; the result lists per-item success/error so you can retry only failures. ` +
      'add/remove take "Category/Tag" strings (missing tags/categories are created unless create_missing=false). ' +
      '"set" replaces all non-automatic tags. reviewed defaults to true (removes the item from the Inbox).',
    inputSchema: {
      items: z.array(z.object({
        file_id: z.number().int(),
        add: z.array(z.string()).optional(),
        remove: z.array(z.string()).optional(),
        set: z.array(z.string()).optional(),
        notes: z.string().optional().describe('Replaces existing notes'),
        favorite: z.boolean().optional(),
        reviewed: z.boolean().default(true),
      })).min(1).max(MAX_BATCH),
      create_missing: z.boolean().default(true),
    },
  }, async ({ items, create_missing }) => {
    const db = getDb()
    const results = []
    for (const item of items) {
      try {
        db.transaction(() => {
          const file = db.prepare('SELECT id FROM files WHERE id = ?').get(item.file_id)
          if (!file) throw new Error('File not found')
          const link = db.prepare('INSERT OR IGNORE INTO file_tags (file_id, tag_id) VALUES (?, ?)')
          if (item.set) {
            db.prepare(`DELETE FROM file_tags WHERE file_id = ? AND tag_id IN (
              SELECT t.id FROM tags t JOIN tag_categories c ON c.id = t.category_id WHERE c.is_system = 0)`).run(file.id)
            for (const s of item.set) link.run(file.id, resolveTag(db, s, { create: create_missing }).id)
          }
          for (const s of item.add || []) link.run(file.id, resolveTag(db, s, { create: create_missing }).id)
          for (const s of item.remove || []) {
            db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?').run(file.id, resolveTag(db, s, { create: false }).id)
          }
          if (item.notes !== undefined) db.prepare('UPDATE files SET notes = ? WHERE id = ?').run(item.notes || null, file.id)
          if (item.favorite !== undefined) db.prepare('UPDATE files SET is_favorite = ? WHERE id = ?').run(item.favorite ? 1 : 0, file.id)
          db.prepare('UPDATE files SET needs_tagging = ? WHERE id = ?').run(item.reviewed ? 0 : 1, file.id)
        })()
        results.push({ file_id: item.file_id, ok: true })
      } catch (e) {
        results.push({ file_id: item.file_id, ok: false, error: e.message })
      }
    }
    const ok = results.filter((r) => r.ok).length
    return json({ applied: ok, failed: results.length - ok, results: results.filter((r) => !r.ok).length ? results : undefined })
  })

  server.registerTool('mark_reviewed', {
    description: 'Mark many files reviewed (or put them back in the Inbox with reviewed=false) without changing tags.',
    inputSchema: { file_ids: z.array(z.number().int()).min(1).max(500), reviewed: z.boolean().default(true) },
  }, async ({ file_ids, reviewed }) => {
    const db = getDb()
    const stmt = db.prepare('UPDATE files SET needs_tagging = ? WHERE id = ?')
    let updated = 0
    db.transaction(() => { for (const id of file_ids) updated += stmt.run(reviewed ? 0 : 1, id).changes })()
    return json({ updated, not_found: file_ids.length - updated })
  })

  return server
}

// ── Express wiring ───────────────────────────────────────────────────────────

function authorized(req) {
  const token = process.env.MOTIONBASE_API_TOKEN
  if (!token) return true
  const header = req.headers.authorization || ''
  const given = header.startsWith('Bearer ') ? header.slice(7) : ''
  const a = Buffer.from(given); const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

// Stateless Streamable HTTP: a fresh server+transport per request, no session to lose on restart.
export async function mcpHandler(req, res) {
  if (!authorized(req)) return res.status(401).json({ error: 'Unauthorized: send "Authorization: Bearer <MOTIONBASE_API_TOKEN>"' })
  if (req.method !== 'POST') {
    return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null })
  }
  const server = createMcpServer()
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => { transport.close(); server.close() })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (err) {
    console.error('MCP error:', err)
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null })
  }
}
