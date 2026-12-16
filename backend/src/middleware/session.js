import { getDb } from '../db/index.js'
import {
  SESSION_COOKIE, isAuthEnabled, parseCookies, resolveSession, setSessionCookie,
} from '../services/auth.js'

// Paths that never need a session even when login is on. The agent API and MCP use bearer tokens.
const PUBLIC = [
  /^\/api\/auth\/(status|login|setup|enable|signup)$/,
  /^\/api\/health$/,
]
const guarded = (p) => p.startsWith('/api/') || p === '/api' || p.startsWith('/thumbnails')
const isPublic = (p) => PUBLIC.some((re) => re.test(p))
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

// Origin (when the browser sends one) must be this host; body requests must be JSON
// (multipart is allowed for uploads only).
function csrfProblem(req) {
  if (SAFE.has(req.method)) return null
  const origin = req.headers.origin
  if (origin !== undefined) {
    let host = null
    try { host = new URL(origin).host } catch { /* "null" etc. */ }
    const allowed = [req.headers.host]
    if (req.app.get('trust proxy')) allowed.push(req.headers['x-forwarded-host'])
    if (!host || !allowed.includes(host)) return 'Cross-origin request blocked'
  }
  const hasBody = Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding']
  if (hasBody && !req.is('json') && !(/^\/api\/upload\/?$/i.test(req.path) && req.is('multipart/form-data'))) {
    return 'Content-Type must be application/json'
  }
  return null
}

// Sets req.authEnabled and req.user (null when login is off). When login is on, everything
// under /api and /thumbnails needs a valid session cookie except the public paths above.
export function sessionMiddleware(req, res, next) {
  const db = getDb()
  req.authEnabled = isAuthEnabled(db)
  req.user = null
  const path = req.path.toLowerCase() // Express matches route prefixes case-insensitively.
  if (!guarded(path) || /^\/api\/agent\/v1(\/|$)/.test(path)) return next()

  if (req.authEnabled) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    const s = resolveSession(db, token)
    if (s) {
      req.user = s.user
      req.sessionId = s.sessionId
      req.sessionToken = token
      if (s.refreshed) setSessionCookie(req, res, token)
    }
  }

  if (req.authEnabled && !req.user && !isPublic(path)) {
    return res.status(401).json({ error: 'Login required', login_required: true })
  }
  const problem = csrfProblem(req)
  if (problem) return res.status(403).json({ error: problem })
  next()
}

// 401 unless signed in (when login is off there is no user, so account routes say so).
export function requireUser(req, res, next) {
  if (req.user) return next()
  res.status(401).json({ error: req.authEnabled ? 'Login required' : 'Login is not enabled', login_required: req.authEnabled })
}

// Admin-only. When login is off everyone is effectively an admin (today's behaviour).
export function requireAdmin(req, res, next) {
  if (!req.authEnabled) return next()
  if (!req.user) return res.status(401).json({ error: 'Login required', login_required: true })
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' })
  next()
}
