import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

// Short-lived signed download links for original media files. The link is stateless: it carries the file id
// and an expiry, bound to the current revision and signed with an HMAC key kept in the secrets table (created on first use, so links survive
// restarts). Anyone holding a valid link can download that one file until it expires, nothing else.
export const MIN_TTL = 60
export const MAX_TTL = 7 * 24 * 3600
export const DEFAULT_TTL = 3600

// Kept in the `secrets` table, never in `settings` (which the settings API exposes).
function secret(db) {
  let row = db.prepare("SELECT value FROM secrets WHERE name = 'download_link_secret'").get()
  if (!row) {
    db.prepare("INSERT OR IGNORE INTO secrets (name, value) VALUES ('download_link_secret', ?)").run(randomBytes(32).toString('hex'))
    row = db.prepare("SELECT value FROM secrets WHERE name = 'download_link_secret'").get()
  }
  return row.value
}

function mac(db, id, exp) {
  const file = db.prepare('SELECT media_rev FROM files WHERE id = ?').get(id)
  if (!file) return null
  return createHmac('sha256', secret(db)).update(`dl:${id}:${file.media_rev}:${exp}`).digest('base64url')
}

export function signDownload(db, id, ttlSeconds = DEFAULT_TTL, now = Date.now()) {
  const ttl = Math.min(MAX_TTL, Math.max(MIN_TTL, Math.floor(Number(ttlSeconds)) || DEFAULT_TTL))
  const exp = Math.floor(now / 1000) + ttl
  return { exp, sig: mac(db, id, exp), expires_at: new Date(exp * 1000).toISOString() }
}

// 'ok' | 'expired' | 'invalid'
export function verifyDownload(db, id, exp, sig, now = Date.now()) {
  const e = Number(exp)
  if (!Number.isInteger(e) || typeof sig !== 'string') return 'invalid'
  const expected = mac(db, id, e)
  if (!expected) return 'invalid'
  const want = Buffer.from(expected)
  const got = Buffer.from(sig)
  if (want.length !== got.length || !timingSafeEqual(want, got)) return 'invalid'
  return e < Math.floor(now / 1000) ? 'expired' : 'ok'
}

export const MIME = {
  mp4: 'video/mp4', mov: 'video/quicktime', avi: 'video/x-msvideo', mkv: 'video/x-matroska', webm: 'video/webm', m4v: 'video/mp4',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
}
export const mimeFor = (filepath) => MIME[String(filepath).split('.').pop().toLowerCase()] || 'application/octet-stream'
