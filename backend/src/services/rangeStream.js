import { createReadStream, openSync, fstatSync, closeSync } from 'fs'

// Parse a Range header against a file of `total` bytes (single byte range only).
// Returns null (no/ignored Range header: send the whole file), 'unsatisfiable' (416) or { start, end } (inclusive).
// Suffix ranges (bytes=-500) mean the last 500 bytes, an end past the size is clamped, and syntax we do not
// understand (other units, several ranges) is ignored, which RFC 9110 allows.
export function parseRange(header, total) {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(String(header || ''))
  if (!m || (!m[1] && !m[2])) return null
  if (!m[1]) {
    const n = parseInt(m[2], 10)
    if (!(n > 0) || total === 0) return 'unsatisfiable'
    return { start: Math.max(0, total - n), end: total - 1 }
  }
  const start = parseInt(m[1], 10)
  const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1
  if (start >= total || start > end) return 'unsatisfiable'
  return { start, end }
}

// Stream a file with Range support (200, 206 or 416). `headers` are added to every response.
// Returns false when the file could not be read (nothing has been sent), so the caller can answer 404.
export function sendFile(req, res, filepath, { contentType = 'application/octet-stream', headers = {}, expected } = {}) {
  // Check and stream the same open file, even if the path is replaced between the two.
  let fd, stat
  try {
    fd = openSync(filepath, 'r')
    stat = fstatSync(fd)
  } catch {
    if (fd != null) closeSync(fd)
    return false
  }
  const total = stat.size
  if (!stat.isFile() || (expected && (total !== expected.file_size || Math.floor(stat.mtimeMs) !== expected.file_mtime_ms))) {
    closeSync(fd)
    return false
  }
  const base = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', ...headers }
  const range = parseRange(req.headers.range, total)
  if (range === 'unsatisfiable') {
    closeSync(fd)
    res.status(416).set({ ...base, 'Content-Range': `bytes */${total}` }).end()
    return true
  }
  let stream
  if (range) {
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${range.start}-${range.end}/${total}`, 'Content-Length': range.end - range.start + 1 })
    stream = createReadStream(filepath, { fd, start: range.start, end: range.end })
  } else {
    res.writeHead(200, { ...base, 'Content-Length': total })
    // Finish on the advertised last byte. An extra EOF read can race a client
    // closing its connection and prevent the catalog delivery receipt.
    stream = createReadStream(filepath, total ? { fd, end: total - 1 } : { fd })
  }
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
  return true
}
