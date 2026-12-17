import { Router } from 'express'
import path from 'path'
import { config } from '../../config.js'
import { getDb } from '../../db/index.js'
import { HttpError } from '../../services/errors.js'
import { clampInt } from '../../services/frames.js'
import { downloadAndProbe } from '../../services/import/importJobs.js'
import { allowedRoots } from '../../services/import/folderImport.js'
import { findMatches, findDuplicateGroups, ensureFingerprints, fingerprintFile, DEFAULT_MIN_SIMILARITY } from '../../services/fingerprint.js'
import { promises as fsp } from 'fs'
import { wrap, parseId, requireFile, resolveFolderParam } from './shared.js'

const router = Router()

// Groups of library videos that are the same content (perceptual fingerprint + duration). Fingerprints are computed
// on demand and cached, at most max_compute per call: repeat while complete is false.
router.get('/duplicates', wrap(async (req, res) => {
  const db = getDb()
  const minSimilarity = req.query.min_similarity === undefined ? DEFAULT_MIN_SIMILARITY : Number(req.query.min_similarity)
  if (!(minSimilarity >= 0.5 && minSimilarity <= 1)) throw new HttpError(400, 'min_similarity must be between 0.5 and 1')
  let folderIds = null
  const folder = resolveFolderParam(db, req.query.folder)
  if (folder === 'none') folderIds = []
  else if (folder) {
    folderIds = db.prepare(`WITH RECURSIVE d(id) AS (SELECT id FROM folders WHERE id = ? UNION ALL SELECT x.id FROM folders x JOIN d ON x.parent_id = d.id) SELECT id FROM d`)
      .all(Number(folder)).map((r) => r.id)
  }
  const out = await findDuplicateGroups(db, { folderIds, minSimilarity, budget: clampInt(req.query.max_compute, 50, 0, 500) })
  res.json({ min_similarity: minSimilarity, ...out })
}))

// Nearest library videos to a URL, a server file, or a library file: { url | path | file_id, limit?, min_similarity?, max_compute?, duration_window? }
router.post('/match', wrap(async (req, res) => {
  const db = getDb()
  const { url, path: p, file_id } = req.body || {}
  const given = [url, p, file_id].filter((v) => v !== undefined)
  if (given.length !== 1) throw new HttpError(400, 'Give exactly one of url, path or file_id')
  const limit = clampInt(req.body.limit, 5, 1, 50)
  const budget = clampInt(req.body.max_compute, 50, 0, 500)
  const minSimilarity = req.body.min_similarity === undefined ? 0 : Number(req.body.min_similarity)
  const rel = req.body.duration_window === undefined ? 0.25 : Number(req.body.duration_window)
  if (!(minSimilarity >= 0 && minSimilarity <= 1)) throw new HttpError(400, 'min_similarity must be between 0 and 1')
  if (!(rel >= 0 && rel <= 1)) throw new HttpError(400, 'duration_window must be between 0 and 1 (fraction of the duration)')
  const window = { rel, floor: 2 }

  let probe, excludeId = null, remove = async () => {}, source
  if (file_id !== undefined) {
    const file = requireFile(db, parseId(file_id))
    if (file.file_type !== 'video') throw new HttpError(400, 'Only videos can be matched')
    await ensureFingerprints(db, [file], { budget: 1 })
    const fresh = db.prepare('SELECT fingerprint FROM files WHERE id = ?').get(file.id)
    if (!fresh.fingerprint || fresh.fingerprint.length % 16) throw new HttpError(422, 'Could not read frames from this file')
    probe = { fingerprint: fresh.fingerprint, duration: file.duration, size: file.file_size }
    excludeId = file.id; source = { file_id: file.id, filename: file.filename }
  } else if (url !== undefined) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) throw new HttpError(400, 'url must be an http(s) URL')
    // A client that hangs up cancels the download (yt-dlp is killed) instead of it running on for up to 30 minutes.
    const ac = new AbortController()
    res.on('close', () => { if (!res.writableFinished) ac.abort() })
    const dl = await downloadAndProbe(url.trim(), { signal: ac.signal })
    probe = dl; remove = dl.remove; source = { url: url.trim() }
  } else {
    if (typeof p !== 'string' || !p.trim()) throw new HttpError(400, 'path must be a file path on the MotionBase server')
    const real = await fsp.realpath(path.resolve(p)).catch(() => null)
    if (!real || !(await fsp.stat(real)).isFile()) throw new HttpError(404, `Not a file on the MotionBase server: ${p}`)
    const roots = await allowedRoots()
    if (!roots.some((r) => { const rel2 = path.relative(r, real); return rel2 === '' || (!rel2.startsWith('..') && !path.isAbsolute(rel2)) })) {
      throw new HttpError(403, `File is outside the allowed import locations (${[config.mediaDir, ...config.importDirs].join(', ')})`)
    }
    probe = await fingerprintFile(real, { fileType: 'video' }); source = { path: real }
  }
  let r
  try { r = await findMatches(db, probe, { minSimilarity, limit, budget, excludeId, window }) } finally { await remove() }
  res.json({
    source: { ...source, duration: probe.duration, file_size: probe.size },
    matches: r.matches, complete: r.complete, unfingerprinted: r.unfingerprinted,
    likely_duplicate: r.matches[0]?.similarity >= DEFAULT_MIN_SIMILARITY ? r.matches[0].file_id : null,
  })
}))

export default router
