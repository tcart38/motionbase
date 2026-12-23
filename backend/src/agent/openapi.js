// OpenAPI 3.1 description of the agent API. docs/openapi.json is generated from this
// (`npm run openapi`); a test keeps the two in sync.

const ref = (n) => ({ $ref: `#/components/schemas/${n}` })
const json = (schema) => ({ content: { 'application/json': { schema } } })
const intArr = { type: 'array', items: { type: 'integer' } }
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'integer' } }
const jpeg = (description) => ({ description, content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } })
const errs = { 401: { $ref: '#/components/responses/Unauthorized' }, 422: { $ref: '#/components/responses/ValidationFailed' } }

const q = (name, schema, description) => ({ name, in: 'query', schema, ...(description ? { description } : {}) })

export function buildOpenApi(version) {
  const updateProps = {
    add_tag_ids: intArr, remove_tag_ids: intArr, set_tag_ids: { ...intArr, description: 'Replace all non-system tags.' },
    add_tags: { type: 'array', items: ref('TagRef'), description: 'Add tags by category + name.' },
    remove_tags: { type: 'array', items: ref('TagRef') },
    set_category_tags: {
      type: 'object', additionalProperties: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      description: 'Replace the tags in only the named categories, e.g. {"Video Type":["Explainer"]}. An empty array clears the category.',
    },
    notes: { type: ['string', 'null'] },
    notes_mode: { type: 'string', enum: ['replace', 'append'], default: 'replace' },
    folder_id: { type: ['integer', 'null'], description: 'null unfiles the file.' },
    folder_path: { type: 'string', description: 'e.g. "Brands/Acme". Created when create_missing is true.' },
    favorite: { type: 'boolean' },
    mark_reviewed: { type: 'boolean', description: 'Stamp agent_reviewed_at; also marks reviewed unless the user requires confirmation.' },
    uploader: { type: ['string', 'null'], description: 'Original author (e.g. the LinkedIn poster). null or "" clears.' },
    upload_source: { type: ['string', 'null'], enum: ['user', 'import', 'scan', null] },
    source_url: { type: ['string', 'null'], description: 'http(s) URL the video came from.' },
    description: { type: ['string', 'null'], description: 'Original caption / description of the source post.' },
    source_post_id: { type: ['string', 'null'], description: 'Id of the source post (e.g. the LinkedIn activity id).' },
    flag: { type: ['object', 'null'], properties: { reason: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 } }, required: ['reason'], description: 'Flag for a human to review instead of guessing (not with mark_reviewed). null clears.' },
  }
  const flags = {
    create_missing: { type: 'boolean', default: false, description: 'Create categories, tags and folders that do not exist.' },
    dry_run: { type: 'boolean', default: false, description: 'Validate and preview; write nothing.' },
  }

  const safety = {
    confirm: { type: 'boolean', default: false, description: 'Required to apply a destructive change; without it nothing changes and needs_confirm is true in the preview.' },
    dry_run: flags.dry_run,
  }
  const catalogOp = (summary, required, properties) => ({post:{
    summary, requestBody:{required:true,...json({type:'object',required,properties})},
    responses:{200:{description:'Catalog result'},400:{description:'Invalid request'},401:errs[401],409:{description:'Run, lease or source changed'}}
  }})
  const lease = {type:'string'}
  const op = (summary, properties) => ({ post: { summary, requestBody: { required: true, ...json({ type: 'object', properties: { ...properties, ...safety } }) }, responses: { 200: { description: 'Result: {action, applied, dry_run, needs_confirm, activity_id, ...}. Applied changes can be undone with POST /activity/{id}/undo.', ...json(ref('OpResult')) }, ...errs } } })

  return {
    openapi: '3.1.0',
    info: {
      title: 'MotionBase Agent API', version,
      description: 'Token-authenticated API for AI agents to triage, tag and organise a MotionBase library. All writes are logged and can be reverted from the UI.',
    },
    servers: [{ url: '/api/agent/v1' }],
    security: [{ bearerAuth: [] }],
    paths: {
      '/': { get: { summary: 'API index', security: [], responses: { 200: { description: 'Index' } } } },
      '/openapi.json': { get: { summary: 'This document', security: [], responses: { 200: { description: 'OpenAPI document' } } } },
      '/status': { get: { summary: 'Counts per review status, lease count, settings, ffmpeg availability', responses: { 200: { description: 'Status' }, ...errs } } },
      '/taxonomy': { get: { summary: 'Categories (with tags, descriptions, selection mode) and folders', responses: { 200: { description: 'Taxonomy' }, 401: errs[401] } } },
      '/files': {
        get: {
          summary: 'List files (cursor pagination by id)',
          parameters: [
            q('status', { type: 'string', enum: ['pending', 'untagged', 'needs_review', 'agent_reviewed', 'reviewed', 'flagged', 'all'], default: 'all' }),
            q('folder', { type: 'string' }, 'Folder id, folder path ("A/B") or "none" for unfiled.'),
            q('subfolders', { type: 'string', enum: ['0', '1'], default: '1' }),
            q('tags', { type: 'string' }, 'Comma-separated tag ids (AND across categories, OR within).'),
            q('search', { type: 'string' }, 'Matches filename, notes, uploader, source caption, published AI description and accepted Moments when enabled'), q('favorites', { type: 'string', enum: ['1'] }),
            q('uploader', { type: 'string' }, 'User id of the account that added it, "none" when nobody is known, or text matching the uploader name (original author or account name, contains, case-insensitive).'),
            q('has_source', { type: 'boolean' }, 'true: has a source_url or source_post_id; false: has neither.'),
            q('source_post_id', { type: 'string' }),
            q('duration_min', { type: 'number' }, 'Seconds.'), q('duration_max', { type: 'number' }, 'Seconds.'),
            q('page_size', { type: 'integer', minimum: 1, maximum: 1000, default: 50 }, 'Alias of limit.'),
            q('limit', { type: 'integer', minimum: 1, maximum: 1000, default: 50 }),
            q('fields', { type: 'string' }, 'Comma-separated file fields to return (id is always included). With compact=1 or export=csv: the columns.'),
            q('compact', { type: 'boolean' }, 'One line per file: {format, columns, lines[], total, next_cursor}.'),
            q('export', { type: 'string', enum: ['csv'] }, 'Return text/csv for the page (headers X-Total-Count, X-Next-Cursor; default page 1000).'),
            q('cursor', { type: 'integer' }, 'next_cursor from the previous page.'),
          ],
          responses: { 200: { description: 'Page of files (JSON, compact JSON or CSV)', ...json({ type: 'object', properties: { files: { type: 'array', items: ref('File') }, total: { type: 'integer' }, next_cursor: { type: ['integer', 'null'] } } }) }, 400: { description: 'Invalid parameter' }, 401: errs[401] },
        },
      },
      '/duplicates': {
        get: {
          summary: 'Groups of library videos with the same content (perceptual fingerprint of a few frames + close duration)',
          parameters: [
            q('folder', { type: 'string' }, 'Only videos in this folder (id or path, with subfolders).'),
            q('min_similarity', { type: 'number', minimum: 0.5, maximum: 1, default: 0.9 }),
            q('max_compute', { type: 'integer', minimum: 0, maximum: 500, default: 50 }, 'Fingerprints to compute in this call (cached afterwards). Repeat while complete is false.'),
          ],
          responses: { 200: { description: '{groups: [{match, min_similarity, suggested_keeper, files[]}], videos_scanned, pending_fingerprints, complete}' }, 401: errs[401] },
        },
      },
      '/match': {
        post: {
          summary: 'Nearest library videos to a URL, a file on the server, or a library file, with similarity scores',
          requestBody: { required: true, ...json({ type: 'object', properties: { url: { type: 'string' }, path: { type: 'string', description: 'File on the server inside MEDIA_DIR or the import folders.' }, file_id: { type: 'integer' }, limit: { type: 'integer', default: 5, maximum: 50 }, min_similarity: { type: 'number', default: 0 }, duration_window: { type: 'number', default: 0.25, description: 'Fraction of the duration candidates may differ by.' }, max_compute: { type: 'integer', default: 50 } } }) },
          responses: { 200: { description: '{source, matches: [{file_id, similarity, duration_diff, same_size}], likely_duplicate, complete}' }, 400: { description: 'Give exactly one of url, path, file_id' }, 401: errs[401] },
        },
      },
      '/files/delete': op('Soft-delete files (Trash). Destructive: needs confirm', { file_ids: intArr, expand_groups: { type: 'boolean' } }),
      '/files/merge': op('Fold duplicates into a keeper (tags, notes, source fields), trash the rest. Destructive: needs confirm', { keep_id: { type: 'integer' }, merge_ids: intArr }),
      '/files/{id}/rename': { parameters: [idParam], ...op('Rename the file on disk and in the library', { filename: { type: 'string', description: 'Basename without a leading dot, .., slash, backslash or NUL. Maximum 200 characters including the extension, preserved if omitted.' } }) },
      '/files/bulk-update': op('Apply changes to every file matching a filter (max 2000; dry_run first; >25 matches need confirm)', { filter: { type: 'object', description: 'status, folder, subfolders, tags, search, favorites, uploader, has_source, source_post_id, duration_min, duration_max' }, changes: { type: 'object', properties: updateProps }, create_missing: flags.create_missing }),
      '/files/{id}/download-url': { parameters: [idParam], post: { summary: 'Short-lived signed link to the original file (GET /dl/{id}/{name}?exp&sig, Range supported, no auth header). Body: {ttl_seconds?: 60..604800, default 3600}', responses: { 200: { description: '{file_id, filename, url, expires_at, expires_in_seconds, size_bytes, mime_type, range_requests}' }, 400: { description: 'Bad ttl_seconds' }, 401: errs[401], 404: { description: 'Not found, trashed or missing on disk' }, 409: { description: 'Media changed on disk since the last scan; rescan first' } } } },
      '/files/{id}/transcript': { parameters: [idParam], get: { summary: 'Speech-to-text from a local whisper (cached). available:false when none is installed', parameters: [q('start', { type: 'number' }), q('end', { type: 'number' }), q('refresh', { type: 'boolean' })], responses: { 200: { description: '{available, status: ok|no_speech_detected|no_audio, text, segments[], language, model, cached}' }, 401: errs[401] } } },
      '/taxonomy/edit': op('Rename, update, move, merge, delete, reorder categories and tags (action: rename_category, update_category, rename_tag, update_tag, move_tag, merge_tags, merge_categories, delete_tag, delete_category, reorder_categories, reorder_tags). merge_* and delete_* need confirm', { action: { type: 'string' }, category: { type: 'string' }, tag: { type: 'string' }, new_name: { type: 'string' }, description: { type: ['string', 'null'] }, selection: { enum: ['single', 'multi'] }, to_category: { type: 'string' }, into_category: { type: 'string' }, into_tag: { type: 'string' }, order: { type: 'array', items: { type: 'string' } } }),
      '/folders/edit': op('Rename, move or delete a folder (action: rename, move, delete). Delete moves contents up one level and needs confirm', { action: { enum: ['rename', 'move', 'delete'] }, folder: { type: ['string', 'integer'] }, new_name: { type: 'string' }, to: { type: ['string', 'integer', 'null'] }, position: { type: 'integer' } }),
      '/style-guide': { get: { summary: 'The stored taxonomy style guide', responses: { 200: { description: '{style_guide}' }, 401: errs[401] } }, put: { summary: 'Set or append to the style guide (logged, undoable)', requestBody: { required: true, ...json({ type: 'object', required: ['text'], properties: { text: { type: 'string' }, mode: { enum: ['replace', 'append'] }, dry_run: flags.dry_run } }) }, responses: { 200: { description: 'Result with activity_id' }, ...errs } } },
      '/start-here': { get: { summary: 'Prioritised checklist of what needs doing now (setup gaps, backlog, drafts, runs, reviews, failures), limited to what this token can do. {all_clear, steps:[{n, who: agent|human, say, tool?}]}', responses: { 200: { description: 'Checklist' }, 401: errs[401] } } },
      '/catalog/backlog': { get: { summary: 'Videos with no done or review catalog item at their current media revision: videos, total_duration (s), unknown_duration, queued (already in a run), unqueued, sample', responses: { 200: { description: 'Backlog' }, 401: errs[401] } } },
      '/catalog/draft': catalogOp('Queue uncataloged videos as a DRAFT run (paused, never starts inference) that an administrator approves with Resume under To review. One open draft at a time. exclude_completed defaults to true', [], { name: { type: 'string' }, scope: { enum: ['all', 'untagged', 'folder', 'ids'] }, folder: { type: 'integer' }, file_ids: { type: 'array', items: { type: 'integer' } }, limit: { type: 'integer' }, exclude_completed: { type: 'boolean', default: true }, min_duration: { type: 'number' }, max_duration: { type: 'number' }, max_bytes: { type: 'integer' }, generate_moments: { type: 'boolean' }, require_coverage: { type: 'boolean' }, token_budget: { type: 'integer' } }),
      '/catalog/start': catalogOp('Start analysis because the user asked for it: pass run_id to approve a draft, or selection options to create an active run (new videos only unless exclude_completed is false). Never resumes a run paused by a checkpoint or an administrator', [], { run_id: { type: 'integer' }, name: { type: 'string' }, scope: { enum: ['all', 'untagged', 'folder', 'ids'] }, folder: { type: 'integer' }, file_ids: { type: 'array', items: { type: 'integer' } }, limit: { type: 'integer' }, exclude_completed: { type: 'boolean', default: true }, min_duration: { type: 'number' }, max_duration: { type: 'number' }, max_bytes: { type: 'integer' }, generate_moments: { type: 'boolean' }, require_coverage: { type: 'boolean' }, token_budget: { type: 'integer' } }),
      '/catalog': { get: { summary:'List catalog runs and progress', responses:{200:{description:'Run summaries'},401:errs[401]} } },
      '/catalog/{id}/report': { parameters:[idParam],get:{summary:'Read run audit and file coverage without claiming work',
        parameters:[q('after',{type:'integer'}),q('limit',{type:'integer',minimum:1,maximum:100}),q('state',{type:'string'})],
        responses:{200:{description:'Run, audit, items, more and next_after'},401:errs[401]} } },
      '/catalog/next': catalogOp('Claim one full video',['run_id'],{run_id:{type:'integer'},owner:{type:'string'},recover:{type:'boolean'},recover_file_id:{type:'integer',minimum:1,description:'Recover only this pending decision for the same owner and token with recover=true'}}),
      '/catalog/renew': catalogOp('Extend lease by an hour',['lease'],{lease}),
      '/catalog/sequence': catalogOp('Sample a short motion sequence',['lease','start','end'],{lease,start:{type:'number'},end:{type:'number'},count:{type:'integer',minimum:2,maximum:12}}),
      '/catalog/submit': catalogOp('Submit full-video review',['lease','model','outcome','evidence','dry_run','watched_full_video'],{
        lease, model:{type:'string'}, outcome:{enum:['done','review','failed']}, evidence:{type:'string'}, dry_run:{type:'boolean'},watched_full_video:{type:'boolean'},
        preview_hash:{type:'string'},prompt_version:{type:'string'},methodology:{type:'string'},reasoning_effort:{type:'string'},failure_code:{type:'string'},
        coverage:{type:'object',description:'Duration, audio, windows, pagination, gaps and telemetry source. See AGENT_API.md.'},
        usage:{type:'object',description:'Total and component token counts including retries, elapsed_ms and optional pricing estimate.'},
        moments:{type:'array',maxItems:50,items:{type:'object',required:['start_ms','end_ms','title','description','confidence','evidence'],
          properties:{start_ms:{type:'integer'},end_ms:{type:'integer'},title:{type:'string'},description:{type:'string'},sound_cue:{type:'string'},
            tags:{type:'array',items:{type:'string'}},confidence:{type:'number'},evidence:{type:'string'}}}},
        ai_description:{type:'string',maxLength:2000,description:'Plain English for search, separate from the source caption. Blank means omitted.'},tokens:{type:'integer',minimum:0},cost_usd:{type:'number',minimum:0},
        tags:{type:'array',maxItems:60,items:{type:'object',required:['category_id','name','confidence'],properties:{category_id:{type:'integer'},name:{type:'string',minLength:1,maxLength:100},evidence:{type:'string',maxLength:1000},confidence:{type:'number',minimum:0,maximum:1}}}}
      }),
      '/queue/next-batch': { post: { summary: 'Claim the next batch AND get taxonomy, style guide, examples and workflow rules in one call', requestBody: { ...json({ type: 'object', properties: { limit: { type: 'integer', default: 8, maximum: 100 }, status: { type: 'string', default: 'pending' }, lease_seconds: { type: 'integer' }, owner: { type: 'string' }, examples: { type: 'integer', default: 3, maximum: 10 } } }) }, responses: { 200: { description: '{files, taxonomy, style_guide, examples, remaining, workflow, ...lease}' }, 401: errs[401] } } },
      '/activity/{id}/undo': { parameters: [idParam], post: { summary: 'Undo one of this token\'s own logged changes', responses: { 200: { description: 'Reverted' }, 403: { description: 'Not your change' }, 404: { description: 'Not found' }, 409: { description: 'Already reverted' }, 401: errs[401] } } },
      '/health': { get: { summary: 'Health check: missing files, failed imports, files without thumbnail/duration, unused tags, tool availability, disk space', responses: { 200: { description: '{ok, errors, warnings, issues[], tools, disk, counts}' }, 401: errs[401] } } },
      '/export': { post: { summary: 'Export metadata as JSON or CSV (inline up to 4 MB, or save: true to the server export folder)', requestBody: { ...json({ type: 'object', properties: { format: { enum: ['json', 'csv'] }, include_trash: { type: 'boolean' }, save: { type: 'boolean' } } }) }, responses: { 200: { description: '{saved, format, bytes, content | path}' }, 401: errs[401] } } },
      '/import/list': { post: { summary: 'Import from pasted text or CSV (same options as /import/urls)', requestBody: { required: true, ...json({ type: 'object', required: ['text'], properties: { text: { type: 'string' }, format: { enum: ['auto', 'lines', 'csv'] }, dry_run: { type: 'boolean' }, on_duplicate: { enum: ['skip', 'enrich', 'import_anyway'] }, multi_video: { enum: ['error', 'import_all'] } } }) }, responses: { 202: { description: 'Job plus parsed count and warnings' }, 400: { description: 'No URLs found / bad CSV' }, 401: errs[401] } } },
      '/files/{id}': {
        parameters: [idParam],
        get: { summary: 'Get a file', responses: { 200: { description: 'File', ...json(ref('File')) }, 404: { description: 'Not found' }, 401: errs[401] } },
        patch: {
          summary: 'Update one file', requestBody: { required: true, ...json({ type: 'object', properties: { ...updateProps, ...flags } }) },
          responses: { 200: { description: 'Applied (see results) plus the updated file' }, ...errs },
        },
      },
      '/files/{id}/moments': { parameters: [idParam], get: { summary: 'The file\'s accepted moments: named time ranges (start_ms/end_ms on media time) with tags. media_rev is the file revision; stale: true on a moment means the file changed since it was marked. 404 code moments_disabled while Moments is off in Settings', responses: { 200: { description: '{file_id, media_rev, moments}' }, 404: { description: 'Unknown file, or moments are turned off' }, 401: errs[401] } } },
      '/files/{id}/analysis-proposals': { parameters: [idParam],
        post: { summary: 'PROPOSE moments (and tags on them), a suggested description and measurements for one video. Everything is recorded as a DRAFT for a person to review on the Review page: drafts are not searchable, and the file is never marked reviewed. Send idempotency_key (resending returns the first result). dry_run:true validates and previews without writing. Identical proposals a person already rejected are skipped (skipped[].reason previously_rejected). Pass media_rev from the file so a changed file answers 409 stale_media_rev. At most 50 moments, 50 measurements, 50 fields per request. Unknown tags are skipped, never created. 404 moments_disabled while Moments is off', requestBody: { required: true, ...json({ type: 'object', required: ['idempotency_key'], properties: {
          idempotency_key: { type: 'string' }, dry_run: { type: 'boolean' }, media_rev: { type: 'integer' }, provider: { type: 'string' }, model: { type: 'string' }, prompt_version: { type: 'string' }, schema_version: { type: 'string' }, taxonomy_version: { type: 'string' }, input_modes: { type: 'array', items: { type: 'string' }, description: 'e.g. frames, audio, transcript' },
          moments: { type: 'array', maxItems: 50, items: { type: 'object', required: ['start_ms', 'end_ms', 'title'], properties: { start_ms: { type: 'integer' }, end_ms: { type: 'integer' }, title: { type: 'string' }, description: { type: 'string' }, sound_cue: { type: 'string' }, tags: { type: 'array', items: {}, description: 'Existing tags: ids or "Category/name"' }, confidence: { type: 'number', minimum: 0, maximum: 1 }, evidence: { type: 'string', description: 'What you saw or heard that supports it' } } } },
          measurements: { type: 'array', maxItems: 50, items: { type: 'object', required: ['name', 'value', 'method'], properties: { name: { type: 'string' }, value: {}, unit: { type: 'string' }, method: { type: 'string', description: 'How it was measured (tool, settings)' }, start_ms: { type: 'integer' }, end_ms: { type: 'integer' } } }, description: 'Facts with a unit and a method, kept apart from suggestions' },
          fields: { type: 'array', maxItems: 50, items: { type: 'object', required: ['field', 'value'], properties: { field: { enum: ['description'] }, value: { type: 'string' }, confidence: { type: 'number' }, evidence: { type: 'string' } } } },
        } }) }, responses: { 201: { description: '{applied, run_id, added: {moments, measurements, fields, skipped}, skipped: [{kind, index, reason}], activity_id}' }, 200: { description: 'dry_run preview, a replayed idempotency_key, or nothing new to record' }, 400: errs[400] ?? { description: 'Invalid input' }, 404: { description: 'Unknown file, or moments are turned off' }, 409: { description: 'stale_media_rev' }, 401: errs[401] } },
        get: { summary: 'What was proposed for this file and what people decided. state: open (pending + rejected, default), pending, all. suggestions[].decision tells you which were rejected', parameters: [q('state', { enum: ['open', 'pending', 'all'] })], responses: { 200: { description: '{pending_count, suggestions, fields, measurements}' }, 404: { description: 'Unknown file, or moments are turned off' }, 401: errs[401] } } },
      '/moments/search': { get: { summary: 'Search moments. q (words) and moment_tags (tag ids) must ALL match the SAME moment: words match title, description, sound cue or tag names; tags are AND across categories, OR within one. The usual file filters (folder, tags = whole-clip tags, favorites, status, duration_min/max, ...) only narrow which files are searched. Files come newest first with their matching moments (matched says which words/tags hit); only accepted, undeleted moments are searched', parameters: [q('q', { type: 'string' }, 'Words, all must match one moment'), q('moment_tags', { type: 'string' }, 'Comma-separated tag ids on the moment'), q('limit', { type: 'integer', maximum: 100, default: 20 }), q('cursor', { type: 'string' }, 'next_cursor from the previous page')], responses: { 200: { description: '{files: [{file_id, filename, duration_ms, media_rev, match_count, moments}], total_files, total_moments, next_cursor}' }, 400: errs[400] ?? { description: 'Neither q nor moment_tags given' }, 404: { description: 'Moments are turned off' }, 401: errs[401] } } },
      '/files/{id}/frames': { parameters: [idParam], get: { summary: 'Evenly spaced frame list with timestamps and URLs', parameters: [q('count', { type: 'integer', maximum: 16, default: 8 }), q('width', { type: 'integer', maximum: 1024, default: 640 })], responses: { 200: { description: 'Frames' }, 503: { description: 'ffmpeg unavailable' } } } },
      '/files/{id}/frames/{i}.jpg': { parameters: [idParam, { name: 'i', in: 'path', required: true, schema: { type: 'integer' } }], get: { summary: 'One frame as JPEG', parameters: [q('count', { type: 'integer', maximum: 16, default: 8 }), q('width', { type: 'integer', maximum: 1024, default: 640 })], responses: { 200: jpeg('Frame'), 404: { description: 'Out of range' }, 503: { description: 'ffmpeg unavailable' } } } },
      '/files/{id}/contact-sheet.jpg': { parameters: [idParam], get: { summary: 'Grid of evenly spaced frames in one JPEG (longest side <= 1568px). Header X-Frame-Times lists each tile timestamp.', parameters: [q('count', { type: 'integer', maximum: 16, default: 9 }), q('cols', { type: 'integer', default: 3 }), q('start', { type: 'number' }, 'Only this time range (seconds).'), q('end', { type: 'number' })], responses: { 200: jpeg('Contact sheet'), 503: { description: 'ffmpeg unavailable' } } } },
      '/files/{id}/thumbnail.jpg': { parameters: [idParam], get: { summary: 'Stored thumbnail', responses: { 200: jpeg('Thumbnail'), 404: { description: 'No thumbnail' } } } },
      '/files/bulk': {
        post: {
          summary: 'Update up to 500 files atomically (validate all, then apply)',
          requestBody: { required: true, ...json({ type: 'object', required: ['updates'], properties: { updates: { type: 'array', maxItems: 500, items: { type: 'object', required: ['file_id'], properties: { file_id: { type: 'integer' }, ...updateProps } } }, ...flags } }) },
          responses: { 200: { description: 'Applied or previewed', ...json(ref('BatchResult')) }, ...errs },
        },
      },
      '/files/apply': {
        post: {
          summary: 'Apply one identical change to many files',
          requestBody: { required: true, ...json({ type: 'object', required: ['file_ids'], properties: { file_ids: intArr, ...updateProps, ...flags } }) },
          responses: { 200: { description: 'Applied or previewed', ...json(ref('BatchResult')) }, ...errs },
        },
      },
      '/files/review': {
        post: {
          summary: 'Mark files reviewed by the agent',
          requestBody: { required: true, ...json({ type: 'object', required: ['file_ids'], properties: { file_ids: intArr, dry_run: flags.dry_run } }) },
          responses: { 200: { description: 'Applied or previewed', ...json(ref('BatchResult')) }, ...errs },
        },
      },
      '/queue/claim': {
        post: {
          summary: 'Lease a batch of files so parallel agents do not overlap',
          requestBody: { ...json({ type: 'object', properties: { limit: { type: 'integer', maximum: 100, default: 10 }, lease_seconds: { type: 'integer', minimum: 30, maximum: 3600, default: 900 }, status: { type: 'string', default: 'pending' }, owner: { type: 'string' } } }) },
          responses: { 200: { description: 'Claimed files' }, 401: errs[401] },
        },
      },
      '/queue/release': {
        post: {
          summary: 'Release leases (all of the owner\'s, or the given file_ids)',
          requestBody: { ...json({ type: 'object', properties: { file_ids: intArr, owner: { type: 'string' } } }) },
          responses: { 200: { description: 'Released count' }, 401: errs[401] },
        },
      },
      '/import/urls': { post: { summary: 'Queue recorded videos for download (yt-dlp) as a background job. Live streams and playlists are unsupported. Duplicates (same source URL / post id, or same content after download) are skipped, enriched or imported anyway per on_duplicate; dry_run reports without importing', requestBody: { required: true, ...json({ type: 'object', properties: { urls: { type: 'array', maxItems: 500, items: { type: 'string' } }, items: { type: 'array', maxItems: 500, items: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, uploader: { type: 'string' }, description: { type: 'string' }, source_post_id: { type: 'string' } } }, description: 'Per-item alternative to urls (both may be given, 500 in total).' }, dry_run: { type: 'boolean', default: false, description: 'Download to scratch space and report duplicate_of / similarity per item; import nothing.' }, on_duplicate: { type: 'string', enum: ['skip', 'enrich', 'import_anyway'], default: 'skip' }, min_similarity: { type: 'number', default: 0.9 } } }) }, responses: { 202: { description: 'Job (poll /import/jobs/{id})' }, 400: errs[400] ?? { description: 'Invalid request' }, 401: errs[401], 429: { description: 'Too many imports queued or running' } } } },
      '/import/folder': { post: { summary: 'Import a folder on the server (must be visible under MEDIA_DIR or inside IMPORT_DIR / IMPORT_ALLOWED_DIRS)', requestBody: { required: true, ...json({ type: 'object', required: ['path'], properties: { path: { type: 'string' }, mode: { type: 'string', enum: ['copy', 'link'], default: 'copy' } } }) }, responses: { 202: { description: 'Job (poll /import/jobs/{id})' }, 403: { description: 'Folder not in an allowed location' }, 404: { description: 'Not a directory' }, 401: errs[401], 429: { description: 'Too many imports queued or running' } } } },
      '/import/jobs': { get: { summary: 'Recent import jobs (no items)', responses: { 200: { description: 'Jobs' }, 401: errs[401] } } },
      '/import/jobs/{id}/retry': { post: { summary: 'Re-run the interrupted items of a job cut off by a server restart (retryable: true), with its original options and attribution. Items already in the library (by source URL) are marked imported, not downloaded again', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: false, ...json({ type: 'object', properties: { include_failed: { type: 'boolean', default: false, description: 'Also re-run failed items' } } }) }, responses: { 202: { description: 'Job' }, 404: { description: 'Unknown job' }, 409: { description: 'Job is still running' }, 401: errs[401], 429: { description: 'Too many imports queued or running' } } } },
      '/import/jobs/{id}': { get: { summary: 'Import job with per-item status (pending, downloading, copying, imported (multi-video posts with multi_video: import_all list file_ids and group_id), duplicate, would_import (dry runs), in_place, failed, interrupted (cut off by a restart; the job is then status interrupted and retryable)). Duplicates carry duplicate_of, duplicate_basis (source_url, source_post_id, content, path), similarity; failures may carry error_code (multi_video_post, not_a_video)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, q('only_problems', { type: 'boolean' }, 'Only failed items')], responses: { 200: { description: 'Job' }, 404: { description: 'Unknown job' }, 401: errs[401] } } },
      '/categories': { post: { summary: 'Create a category (idempotent)', requestBody: { required: true, ...json({ type: 'object', required: ['name'], properties: { name: { type: 'string' }, description: { type: 'string' }, selection: { type: 'string', enum: ['single', 'multi'], default: 'multi' } } }) }, responses: { 200: { description: 'Already existed (created: false)' }, 201: { description: 'Created (created: true)' }, 401: errs[401] } } },
      '/tags': { post: { summary: 'Create a tag (idempotent)', requestBody: { required: true, ...json({ type: 'object', required: ['name'], properties: { category_id: { type: 'integer' }, category: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, create_missing: { type: 'boolean' } } }) }, responses: { 200: { description: 'Already existed' }, 201: { description: 'Created' }, 401: errs[401] } } },
      '/folders': { post: { summary: 'Create a folder path (idempotent)', requestBody: { required: true, ...json({ type: 'object', properties: { path: { type: 'string', example: 'Brands/Acme' }, name: { type: 'string' }, parent_id: { type: 'integer' }, parent_path: { type: 'string' } } }) }, responses: { 200: { description: 'Already existed' }, 201: { description: 'Created' }, 401: errs[401] } } },
      '/activity': { get: { summary: 'Recent agent writes (newest first)', parameters: [q('limit', { type: 'integer', default: 50 }), q('cursor', { type: 'integer' }), q('id', { type: 'integer' }, 'Return one entry with before/after snapshots.')], responses: { 200: { description: 'Activity' }, 401: errs[401] } } },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: 'Token created in Settings > AI (mb_...), or AGENT_API_TOKEN.' } },
      responses: {
        Unauthorized: { description: 'Missing or invalid bearer token', ...json(ref('Error')) },
        ValidationFailed: { description: 'Nothing was applied; per-item errors listed', ...json({ type: 'object', properties: { error: { type: 'string' }, errors: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, file_id: { type: 'integer' }, errors: { type: 'array', items: { type: 'string' } } } } } } }) },
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'string' } } },
        TagRef: { type: 'object', required: ['category', 'name'], properties: { category: { type: 'string' }, name: { type: 'string' } } },
        File: {
          type: 'object',
          properties: {
            id: { type: 'integer' }, filename: { type: 'string' }, path: { type: 'string' }, file_type: { enum: ['video', 'image'] },
            duration: { type: ['number', 'null'] }, width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] }, fps: { type: ['number', 'null'] },
            aspect_ratio: { type: ['string', 'null'] }, notes: { type: ['string', 'null'] }, is_favorite: { type: 'boolean' },
            flag: { type: ['object', 'null'], properties: { reason: { type: 'string' }, confidence: { type: ['number', 'null'] }, at: { type: 'string' } } },
            description: { type: ['string', 'null'] }, source_url: { type: ['string', 'null'] }, source_post_id: { type: ['string', 'null'] },
            uploader: { type: ['string', 'null'], description: 'Original author when one was set, else the display name of the account that added the file; null when unknown.' },
            uploader_account: { type: ['string', 'null'], description: 'Display name of the account that added the file.' }, upload_source: { type: ['string', 'null'], enum: ['user', 'import', 'scan', null] },
            group_id: { type: ['integer', 'null'], description: 'Media group this clip belongs to (e.g. the items of one post), else null.' },
            group_title: { type: ['string', 'null'] }, group_position: { type: ['integer', 'null'], description: '0-based position within the group.' },
            group_size: { type: ['integer', 'null'], description: 'Live (non-trashed) members of the group.' },
            folder_id: { type: ['integer', 'null'] }, folder_path: { type: ['string', 'null'] },
            tags: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, category: { type: 'string' }, source: { enum: ['user', 'agent', 'system'] } } } },
            tags_by_category: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
            review: { type: 'object', properties: { status: { enum: ['pending', 'needs_review', 'reviewed'] }, reviewed_at: { type: ['string', 'null'] }, reviewed_by: { type: ['string', 'null'] }, agent_reviewed_at: { type: ['string', 'null'] } } },
            lease: { type: ['object', 'null'], properties: { owner: { type: 'string' }, until: { type: 'string' } } },
            urls: { type: 'object', properties: { thumbnail: { type: 'string' }, frames: { type: 'string' }, contact_sheet: { type: 'string' } } },
          },
        },
        OpResult: { type: 'object', properties: { action: { type: 'string' }, applied: { type: 'boolean' }, dry_run: { type: 'boolean' }, needs_confirm: { type: 'boolean' }, activity_id: { type: ['integer', 'null'] }, message: { type: 'string' } }, additionalProperties: true },
        BatchResult: {
          type: 'object',
          properties: {
            dry_run: { type: 'boolean' }, applied: { type: 'integer' }, unchanged: { type: 'integer' },
            activity_id: { type: ['integer', 'null'], description: 'Revert from the UI (POST /api/activity/{id}/revert).' },
            created: { type: 'object', properties: { categories: { type: 'array', items: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' } }, folders: { type: 'array', items: { type: 'string' } } } },
            results: { type: 'array', items: { type: 'object', properties: { file_id: { type: 'integer' }, changed: { type: 'boolean' }, tags_added: { type: 'array', items: { type: 'string' } }, tags_removed: { type: 'array', items: { type: 'string' } } } } },
          },
        },
      },
    },
  }
}
