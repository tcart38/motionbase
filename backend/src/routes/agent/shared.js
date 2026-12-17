import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { config } from '../../config.js'
import { HttpError } from '../../services/errors.js'
import { buildFileFilter, uploadersFor, groupInfoFor } from '../../services/fileQuery.js'
import { getPathMap, findByPath } from '../../services/folders.js'

export const BASE = '/api/agent/v1'
export const STATUSES = ['pending', 'untagged', 'needs_review', 'agent_reviewed', 'reviewed', 'flagged', 'all']

// Express 4 does not catch rejected promises from async handlers.
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const { version } = JSON.parse(readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'))

export function parseId(v) {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'Invalid id')
  return n
}

export function requireFile(db, id) {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
  if (!f || f.deleted_at) throw new HttpError(404, 'File not found')
  return f
}

function relPath(filepath) {
  const rel = path.relative(config.mediaDir, filepath)
  return rel.startsWith('..') ? path.basename(filepath) : rel.split(path.sep).join('/')
}

function reviewStatus(f) {
  if (f.reviewed_at) return 'reviewed'
  if (f.agent_reviewed_at) return 'needs_review'
  return 'pending'
}

export function serializeFiles(db, rows) {
  if (rows.length === 0) return []
  const pathMap = getPathMap(db)
  const ids = rows.map((r) => r.id)
  const tagRows = db.prepare(`
    SELECT ft.file_id, ft.source, ft.confidence, t.id, t.name, c.id AS category_id, c.name AS category
    FROM file_tags ft JOIN tags t ON t.id = ft.tag_id JOIN tag_categories c ON c.id = t.category_id
    WHERE ft.file_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.name, t.name
  `).all(...ids)
  const descriptions = new Map(db.prepare(`SELECT d.file_id,d.ai_description FROM current_descriptions d
    JOIN files f ON f.id=d.file_id AND f.media_rev=d.revision
    WHERE d.file_id IN (${ids.map(() => '?').join(',')}) ORDER BY d.run_id`).all(...ids).map(row=>[row.file_id,row.ai_description]))
  const byFile = {}
  for (const t of tagRows) {
    ;(byFile[t.file_id] = byFile[t.file_id] || []).push(
      { id: t.id, name: t.name, category_id: t.category_id, category: t.category, source: t.source, confidence:t.confidence }
    )
  }
  const uploaders = uploadersFor(db, rows)
  const groups = groupInfoFor(db, rows)
  const now = new Date().toISOString()
  return rows.map((f) => {
    const tags = byFile[f.id] || []
    const prefix = `${BASE}/files/${f.id}`
    return {
      id: f.id,
      filename: f.filename,
      path: relPath(f.filepath),
      file_type: f.file_type,
      duration: f.duration, width: f.width, height: f.height, fps: f.fps,
      aspect_ratio: f.aspect_ratio, file_size: f.file_size, date_added: f.date_added,
      is_missing: !!f.is_missing,
      is_favorite: !!f.is_favorite,
      notes: f.notes,
      description: f.description ?? null, ai_description: descriptions.get(f.id) ?? null,
      // the original author when one was set (e.g. the LinkedIn poster), otherwise the account that added the file
      uploader: f.uploader_name ?? (f.uploaded_by ? uploaders.get(f.uploaded_by)?.display_name ?? null : null),
      uploader_account: f.uploaded_by ? uploaders.get(f.uploaded_by)?.display_name ?? null : null,
      upload_source: f.upload_source ?? null,
      source_url: f.source_url ?? null,
      source_post_id: f.source_post_id ?? null,
      flag: f.flagged_at ? { reason: f.flag_reason, confidence: f.flag_confidence, at: f.flagged_at } : null,
      group_id: f.group_id ?? null,
      group_title: f.group_id ? groups.get(f.group_id)?.title ?? null : null,
      group_position: f.group_id ? f.group_position ?? null : null,
      group_size: f.group_id ? groups.get(f.group_id)?.size ?? 0 : null,
      folder_id: f.folder_id,
      folder_path: f.folder_id ? pathMap.get(f.folder_id) ?? null : null,
      tags,
      tags_by_category: tags.reduce((acc, t) => ((acc[t.category] = acc[t.category] || []).push(t.name), acc), {}),
      review: {
        status: reviewStatus(f),
        needs_tagging: !!f.needs_tagging,
        reviewed_at: f.reviewed_at, reviewed_by: f.reviewed_by,
        agent_reviewed_at: f.agent_reviewed_at,
      },
      lease: f.lease_owner && f.lease_until > now ? { owner: f.lease_owner, until: f.lease_until } : null,
      urls: {
        thumbnail: `${prefix}/thumbnail.jpg`,
        frames: `${prefix}/frames`,
        contact_sheet: `${prefix}/contact-sheet.jpg`,
      },
    }
  })
}

export const fileById = (db, id) => serializeFiles(db, [requireFile(db, id)])[0]

export function resolveFolderParam(db, folder) {
  if (folder === undefined || folder === '' || folder === 'none') return folder || ''
  if (/^\d+$/.test(folder)) return folder
  const f = findByPath(db, folder)
  if (!f) throw new HttpError(404, `Folder "${folder}" not found`)
  return String(f.id)
}

export const num = (name, v) => {
  if (v === undefined || v === '') return ''
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${name} must be a non-negative number`)
  return n
}

export function filterFromParams(db, p) {
  const { status = 'all', folder, subfolders = '1', tags = '', search = '', favorites = '', uploader = '' } = p
  if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`)
  return buildFileFilter(db, {
    status: status === 'all' ? '' : status,
    folder: resolveFolderParam(db, folder === undefined ? undefined : String(folder)), subfolders: String(subfolders), tags, search: String(search),
    favorites: String(favorites), uploader: String(uploader),
    hasSource: p.has_source ?? '', sourcePostId: p.source_post_id ?? '',
    durationMin: num('duration_min', p.duration_min), durationMax: num('duration_max', p.duration_max),
  })
}
