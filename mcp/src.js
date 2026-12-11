import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] })
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] })

/**
 * Thin MCP wrapper over the MotionBase Agent API. `env` supplies MOTIONBASE_URL and MOTIONBASE_TOKEN;
 * `fetchImpl` is injectable for tests.
 */
export function createServer(env = process.env, fetchImpl = fetch) {
  const base = String(env.MOTIONBASE_URL || 'http://localhost:3001').replace(/\/+$/, '').replace(/\/api\/agent\/v1$/, '') + '/api/agent/v1'
  const token = env.MOTIONBASE_TOKEN

  async function call(method, path, { query, body, binary, raw } = {}) {
    if (!token) throw new Error('MOTIONBASE_TOKEN is not set. Create a token in MotionBase under Settings > Agent API.')
    const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])) : ''
    let res
    try {
      res = await fetchImpl(base + path + qs, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(120000),
      })
    } catch (err) {
      throw new Error(`Could not reach MotionBase at ${base}: ${err.message}`)
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      const detail = data.errors ? `\n${JSON.stringify(data.errors, null, 2)}` : ''
      throw new Error(`MotionBase returned ${res.status}: ${data.error || res.statusText}${detail}`)
    }
    if (raw) return { text: await res.text(), headers: res.headers }
    if (binary) return { data: Buffer.from(await res.arrayBuffer()), headers: res.headers, type: res.headers.get('content-type') || 'image/jpeg' }
    return res.json()
  }

  const server = new McpServer({ name: 'motionbase', version: '0.10.0' })
  const tool = (name, description, shape, handler) =>
    server.registerTool(name, { description, inputSchema: shape }, async (args) => {
      try { return await handler(args) } catch (err) { return fail(err.message) }
    })

  tool('motionbase_status',
    'Start here. Counts of pending / needs-review / reviewed / untagged videos in the MotionBase library, and whether frame extraction is available.',
    {}, async () => text(await call('GET', '/status')))

  tool('motionbase_taxonomy',
    "Read the user's rules: every category (with description and whether it allows one tag or many), its tags, and the folder tree. Read this before tagging and prefer existing tags.",
    {}, async () => text(await call('GET', '/taxonomy')))

  tool('motionbase_list_files',
    'List videos (every clip separately; clips of one media group carry group_id/group_title/group_position, tag each one). status: pending (untouched), untagged, needs_review (AI-reviewed, awaiting the user), reviewed, all. Paginated: pass next_cursor back as cursor. For big sweeps use compact:true (one line per video) or export:"csv", with page_size up to 1000 and fields to choose the columns.',
    {
      status: z.enum(['pending', 'untagged', 'needs_review', 'reviewed', 'agent_reviewed', 'all']).optional(),
      folder: z.string().optional().describe('Folder id, folder path like "Brands/Acme", or "none" for unfiled'),
      search: z.string().optional().describe('Matches filename or notes'),
      tags: z.string().optional().describe('Comma-separated tag ids'),
      uploader: z.string().optional().describe('Text matched against the uploader name (original author or account name), "none" when unknown, or an account user id'),
      has_source: z.boolean().optional().describe('true: has a source_url or source_post_id; false: has neither'),
      source_post_id: z.string().optional(),
      duration_min: z.number().min(0).optional().describe('Seconds'),
      duration_max: z.number().min(0).optional().describe('Seconds'),
      fields: z.string().optional().describe('Comma-separated fields to return (id is always included), e.g. "id,filename,duration,uploader,source_url". Also the columns for compact and export. Available: id, filename, path, file_type, duration, width, height, fps, aspect_ratio, file_size, date_added, is_missing, is_favorite, notes, description, uploader, uploader_account, upload_source, source_url, source_post_id, group_id, group_title, group_position, group_size, folder_id, folder_path, tags, tags_by_category, review, review_status, lease, urls'),
      compact: z.boolean().optional().describe('Return {columns, lines[]}: one "a | b | c" line per video instead of full objects'),
      export: z.enum(['csv']).optional().describe('Return the page as CSV text (default page_size 1000)'),
      page_size: z.number().int().min(1).max(1000).optional().describe('Default 50'),
      limit: z.number().int().min(1).max(1000).optional().describe('Same as page_size'),
      cursor: z.string().optional(),
    },
    async ({ export: exp, compact, has_source, ...a }) => {
      const query = { ...a, compact: compact ? 1 : undefined, has_source: has_source === undefined ? undefined : has_source, export: exp }
      if (!exp) return text(await call('GET', '/files', { query }))
      const r = await call('GET', '/files', { query, raw: true })
      const next = r.headers.get('x-next-cursor')
      return { content: [
        { type: 'text', text: r.text },
        { type: 'text', text: `total=${r.headers.get('x-total-count')} next_cursor=${next || 'none'}${next ? ' (pass it back as cursor for the next page)' : ''}` },
      ] }
    })

  tool('motionbase_get_file', 'Full details for one video: tags by category, notes, folder, review state, duration, size.',
    { id: z.number().int() }, async ({ id }) => text(await call('GET', `/files/${id}`)))

  tool('motionbase_view_contact_sheet',
    'See a video: returns ONE image tiling evenly spaced frames (reading order, left to right, top to bottom) plus the timestamp of each tile. Use this to decide what a video is.',
    { id: z.number().int(), count: z.number().int().min(1).max(16).optional().describe('Frames, default 9'), cols: z.number().int().min(1).max(8).optional() },
    async ({ id, count, cols }) => {
      const r = await call('GET', `/files/${id}/contact-sheet.jpg`, { query: { count: count ?? 9, cols }, binary: true })
      const times = r.headers.get('x-frame-times')
      return { content: [
        { type: 'image', data: r.data.toString('base64'), mimeType: r.type.split(';')[0] },
        { type: 'text', text: times ? `Tile timestamps (seconds): ${times}` : `Contact sheet for file ${id}` },
      ] }
    })

  tool('motionbase_view_frame',
    'Look closer: one full frame of a video (index counts from 0 within `count` evenly spaced frames).',
    { id: z.number().int(), index: z.number().int().min(0).max(15), count: z.number().int().min(1).max(16).optional(), width: z.number().int().min(64).max(1024).optional() },
    async ({ id, index, count, width }) => {
      const r = await call('GET', `/files/${id}/frames/${index}.jpg`, { query: { count: count ?? 8, width: width ?? 768 }, binary: true })
      return { content: [{ type: 'image', data: r.data.toString('base64'), mimeType: r.type.split(';')[0] }] }
    })

  tool('motionbase_claim_files',
    'Claim a batch of videos to work on (leased so other agents skip them). Returns the files. Release anything you do not finish.',
    { limit: z.number().int().min(1).max(100).optional().describe('default 10'), status: z.enum(['pending', 'untagged', 'needs_review']).optional(), lease_seconds: z.number().int().min(30).max(3600).optional(), owner: z.string().optional() },
    async (a) => text(await call('POST', '/queue/claim', { body: a })))

  tool('motionbase_release_files', 'Release claimed videos you are not going to finish (omit file_ids to release everything you hold).',
    { file_ids: z.array(z.number().int()).optional() },
    async (a) => text(await call('POST', '/queue/release', { body: a })))

  const update = z.object({
    file_id: z.number().int(),
    set_category_tags: z.record(z.string(), z.array(z.string())).optional().describe('{"Video Type": ["Explainer"]} replaces only that category (empty array clears)'),
    add_tags: z.array(z.object({ category: z.string(), name: z.string() })).optional(),
    remove_tags: z.array(z.object({ category: z.string(), name: z.string() })).optional(),
    add_tag_ids: z.array(z.number().int()).optional(),
    remove_tag_ids: z.array(z.number().int()).optional(),
    notes: z.string().nullable().optional(),
    notes_mode: z.enum(['replace', 'append']).optional(),
    folder_path: z.string().optional().describe('e.g. "Brands/Acme"'),
    folder_id: z.number().int().nullable().optional(),
    favorite: z.boolean().optional(),
    mark_reviewed: z.boolean().optional().describe('Only when confident; otherwise leave pending with a note'),
    uploader: z.string().nullable().optional().describe('Original author, e.g. the LinkedIn poster (null clears)'),
    upload_source: z.enum(['user', 'import', 'scan']).nullable().optional(),
    source_url: z.string().nullable().optional().describe('http(s) URL the video came from'),
    description: z.string().nullable().optional().describe('Original caption / description of the source post'),
    source_post_id: z.string().nullable().optional().describe('Id of the source post'),
  })
  tool('motionbase_update_files',
    'Tag, annotate, file, set source details (uploader, upload_source, source_url, description, source_post_id) and mark reviewed up to 500 videos in one all-or-nothing call. ALWAYS run once with dry_run:true first and check the result. Returns an activity_id the user can use to undo.',
    { updates: z.array(update).min(1).max(500), create_missing: z.boolean().optional().describe('Create unknown categories/tags/folders instead of failing'), dry_run: z.boolean().optional() },
    async (a) => text(await call('POST', '/files/bulk', { body: a })))

  tool('motionbase_create',
    'Create a category, tag or folder (idempotent). Prefer existing ones; give new tags a short description.',
    {
      kind: z.enum(['category', 'tag', 'folder']),
      name: z.string().optional().describe('Category/tag name'),
      category: z.string().optional().describe('For a tag: the category name'),
      description: z.string().optional(),
      selection: z.enum(['single', 'multi']).optional().describe('For a category'),
      path: z.string().optional().describe('For a folder: "Parent/Child"'),
    },
    async ({ kind, ...rest }) => {
      const path = { category: '/categories', tag: '/tags', folder: '/folders' }[kind]
      return text(await call('POST', path, { body: rest }))
    })

  tool('motionbase_import_urls',
    "Download videos from URLs (anything yt-dlp supports) into the library, up to 500 per call, as a background job (returns a job id; poll motionbase_import_job). Give plain `urls` and/or `items` ({url, uploader, description, source_post_id}) to attach source details on import. Duplicates are detected by source URL / source_post_id and, after downloading, by content (similar duration and perceptual hash of a few frames). on_duplicate: skip (default) | enrich (fill the existing video's empty source fields) | import_anyway. ALWAYS try dry_run:true first: it downloads to scratch space and reports per item duplicate_of (file id), similarity and what would happen, importing nothing. Imported videos appear as pending: tag them with the other tools. Multi-video LinkedIn posts fail per item with error_code multi_video_post (use the web UI for those).",
    {
      urls: z.array(z.string()).max(500).optional(),
      items: z.array(z.object({
        url: z.string(), uploader: z.string().optional(), description: z.string().optional(), source_post_id: z.string().optional(),
      })).max(500).optional().describe('Per-item alternative to urls; urls and items together are limited to 500'),
      dry_run: z.boolean().optional(),
      on_duplicate: z.enum(['skip', 'enrich', 'import_anyway']).optional(),
      min_similarity: z.number().min(0.5).max(1).optional().describe('Content match threshold, default 0.9'),
    },
    async (a) => text(await call('POST', '/import/urls', { body: a })))

  tool('motionbase_find_duplicates',
    'Group videos already in the library that are the same content (close duration + similar perceptual hash of a few frames), each group with a suggested_keeper (best tagged / oldest). Fingerprints are computed on first use and cached, at most max_compute per call: repeat while complete is false. Read-only.',
    {
      folder: z.string().optional().describe('Only this folder (id or path, includes subfolders)'),
      min_similarity: z.number().min(0.5).max(1).optional().describe('Default 0.9; 0.97+ is effectively the same footage'),
      max_compute: z.number().int().min(0).max(500).optional().describe('Fingerprints to compute this call, default 50'),
    },
    async (a) => text(await call('GET', '/duplicates', { query: a })))

  tool('motionbase_match_candidates',
    'Find the library videos nearest to a video you have not imported: pass a url (downloaded to scratch space, not imported), a path to a file on the MotionBase server, or the file_id of a library video. Returns matches with similarity scores (0-1; 0.9+ is the same content), duration difference and same_size. Read-only. Use it to decide whether something is already in the library.',
    {
      url: z.string().optional(), path: z.string().optional(), file_id: z.number().int().optional(),
      limit: z.number().int().min(1).max(50).optional().describe('Default 5'),
      min_similarity: z.number().min(0).max(1).optional(),
      duration_window: z.number().min(0).max(1).optional().describe('Candidates may differ in duration by this fraction (default 0.25; widen to find trimmed cuts)'),
      max_compute: z.number().int().min(0).max(500).optional(),
    },
    async (a) => text(await call('POST', '/match', { body: a })))

  tool('motionbase_import_folder',
    "Import every video/image in a folder on the MotionBase SERVER (as the server sees it, e.g. /import/brandA in Docker). The folder must be inside MEDIA_DIR or the server's import folder (IMPORT_DIR, default /import). Files outside MEDIA_DIR are copied (or hard-linked with mode 'link') into media/imports/<folder>/; files already inside MEDIA_DIR are just indexed. Re-running skips what was already copied. Background job: poll motionbase_import_job.",
    { path: z.string().describe('Absolute folder path on the server'), mode: z.enum(['copy', 'link']).optional() },
    async (a) => text(await call('POST', '/import/folder', { body: a })))

  tool('motionbase_import_job',
    'Status of an import job: per-item imported / duplicate / in_place / failed (with error) and file_id, plus counts and done. Omit job_id to list recent jobs. Wait until done is true.',
    { job_id: z.string().optional(), only_problems: z.boolean().optional().describe('Only list failed items') },
    async ({ job_id, only_problems }) => text(await call('GET', job_id ? `/import/jobs/${encodeURIComponent(job_id)}` : '/import/jobs', { query: { only_problems } })))

  tool('motionbase_recent_activity', 'Recent changes agents made (ids can be reverted by the user in MotionBase).',
    { limit: z.number().int().min(1).max(100).optional() },
    async (a) => text(await call('GET', '/activity', { query: a })))

  return server
}
