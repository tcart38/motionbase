import { createReadStream, constants, promises as fs } from 'fs'
import { createHash } from 'crypto'
import path from 'path'
import { config } from '../../config.js'
import { getDb } from '../../db/index.js'
import { HttpError } from '../errors.js'
import { actorFromAgent } from '../history.js'
import { mediaType, runScanAndWait } from '../scanner.js'

async function walk(dir, out = []) {
  let entries
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walk(full, out)
    else if (e.isFile() && mediaType(e.name)) out.push(full)
  }
  return out
}

const isInside = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function visibleMediaPath(root, input) {
  const relative = path.relative(root, input)
  if (relative.split(path.sep).some((part) => part.startsWith('.'))) throw new HttpError(403, 'Hidden media folders cannot be imported')
  return relative
}

async function realOrNull(p) { try { return await fs.realpath(p) } catch { return null } }

export async function allowedRoots() {
  const roots = []
  for (const d of [config.mediaDir, ...config.importDirs]) { const r = await realOrNull(d); if (r) roots.push(r) }
  return roots
}

export async function prepareFolder(folder, { mode = 'copy' } = {}) {
  if (typeof folder !== 'string' || !folder.trim()) throw new HttpError(400, 'path is required')
  if (!['copy', 'link'].includes(mode)) throw new HttpError(400, 'mode must be "copy" or "link"')
  const roots = await allowedRoots()
  const src = await realOrNull(path.resolve(folder))
  if (!src || !(await fs.stat(src)).isDirectory()) throw new HttpError(404, `Not a directory on the MotionBase server: ${folder}`)
  if (!roots.some((r) => isInside(r, src))) {
    throw new HttpError(403, `Folder is outside the allowed import locations (${[config.mediaDir, ...config.importDirs].join(', ')}). Mount it there, or set IMPORT_DIR / IMPORT_ALLOWED_DIRS.`)
  }

  const mediaReal = (await realOrNull(config.mediaDir)) || config.mediaDir
  const in_place = isInside(mediaReal, src)
  if (in_place) visibleMediaPath(mediaReal, src)
  return { files: await walk(src), source: src, mode, in_place }
}

async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// A staged upload/download can be linked into place and unlinked by its caller.
// Only folder imports deduplicate collisions, including earlier numbered copies.
export async function placeFile(src, dest, { mode = 'link', deduplicate = false } = {}) {
  const { dir, name, ext } = path.parse(dest)
  const indexed = getDb().prepare('SELECT is_missing, deleted_at FROM files WHERE filepath = ?')
  let stem = name
  let sourceHash
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ext : ` (${n})${ext}`
    while (stem && Buffer.byteLength(stem + suffix) > 255) stem = stem.replace(/.$/su, '')
    const candidate = path.join(dir, stem + suffix)
    // A missing file still owns its library row, including its tags and history.
    const row = indexed.get(candidate)
    if (!row) {
      try {
        if (mode === 'link') {
          try {
            await fs.link(src, candidate)
            return { dest: candidate }
          } catch (err) {
            if (err.code === 'EEXIST') throw err
            // Cross-device and read-only mounts may not allow hard links.
          }
        }
        await fs.copyFile(src, candidate, constants.COPYFILE_EXCL)
        return { dest: candidate }
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
    }
    if (!deduplicate || row?.is_missing || row?.deleted_at) continue
    const b = await fs.lstat(candidate).catch((err) => { if (err.code !== 'ENOENT') throw err })
    if (!b?.isFile()) continue
    const a = await fs.stat(src)
    if (a.size !== b.size) continue
    if ((a.dev === b.dev && a.ino === b.ino) || (sourceHash ??= await digest(src)) === await digest(candidate)) {
      return { dest: candidate, duplicate: true }
    }
  }
}

export async function folderWorker(job, persistItem) {
  const { source, mode, in_place } = job
  const mediaReal = await fs.realpath(config.mediaDir)
  const destRoot = path.join(config.mediaDir, 'imports', path.basename(source))
  const claim = { source: 'import', by: actorFromAgent(job.agent), detail: { folder: source } }
  job.scan = await runScanAndWait(async (index) => {
    for (const it of job.items) {
      if (it.status !== 'pending') continue
      try {
        if (await fs.realpath(it.input) !== it.input || !isInside(source, it.input)) throw new Error('Source file moved outside the import folder')
        if (in_place) {
          it.file_id = await index(path.join(config.mediaDir, visibleMediaPath(mediaReal, it.input)))
          it.status = 'in_place'
        } else {
          it.status = 'copying'
          const target = path.join(destRoot, path.relative(source, it.input))
          await fs.mkdir(path.dirname(target), { recursive: true })
          if (!isInside(mediaReal, await fs.realpath(path.dirname(target)))) throw new Error('Destination outside the media folder')
          const { dest, duplicate } = await placeFile(it.input, target, { mode, deduplicate: true })
          it.dest = dest
          it.file_id = await index(dest, duplicate ? undefined : claim)
          it.status = duplicate ? 'duplicate' : 'imported'
          if (duplicate) it.note = 'Already copied (same content)'
        }
      } catch (err) { it.status = 'failed'; it.error = err.message }
      persistItem(job, it)
    }
  })
}
