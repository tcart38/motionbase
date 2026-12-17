import { Router } from 'express'
import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { getDb } from '../db/index.js'
import { reschedule } from '../services/scheduler.js'
import { requireAdmin } from '../middleware/session.js'
import { audit, userActor } from '../services/auth.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(readFileSync(path.join(__dirname, '../../package.json'), 'utf8'))

const router = Router()

const isBool = (v) => typeof v === 'boolean'
// The only settings this API reads or writes. Anything else in the settings table (style guide, internal flags)
// is never returned and cannot be set here. Secrets do not belong in this table at all (see the `secrets` table).
const PUBLIC = {
  scan_interval: { default: '30', parse: (v) => { const n = parseInt(v, 10); return Number.isNaN(n) || n < 0 ? { error: 'Invalid scan_interval' } : { value: String(n) } } },
  agent_requires_confirmation: { default: 'false', parse: (v) => isBool(v) ? { value: String(v) } : { error: 'agent_requires_confirmation must be a boolean' } },
  signups_enabled: { default: 'false', parse: (v) => isBool(v) ? { value: String(v) } : { error: 'signups_enabled must be a boolean' } },
  moments_enabled: { default: 'false', parse: (v) => isBool(v) ? { value: String(v) } : { error: 'moments_enabled must be a boolean' } },
  moments_auto_accept: { default: 'true', parse: (v) => isBool(v) ? { value: String(v) } : { error: 'moments_auto_accept must be a boolean' } },
  signups_require_approval: { default: 'true', parse: (v) => isBool(v) ? { value: String(v) } : { error: 'signups_require_approval must be a boolean' } },
}

function publicSettings(db) {
  const out = {}
  for (const [key, def] of Object.entries(PUBLIC)) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    out[key] = row ? row.value : def.default
  }
  return out
}

router.get('/', (req, res) => {
  res.json({ ...publicSettings(getDb()), version })
})

router.put('/', requireAdmin, (req, res) => {
  const db = getDb()
  const body = req.body && typeof req.body === 'object' ? req.body : {}

  // Validate everything first so a bad value never leaves a half-applied update.
  const updates = {}
  for (const [key, def] of Object.entries(PUBLIC)) {
    if (body[key] === undefined) continue
    const r = def.parse(body[key])
    if (r.error) return res.status(400).json({ error: r.error })
    updates[key] = r.value
  }

  const keys = Object.keys(updates)
  if (keys.length) {
    db.transaction(() => {
      for (const k of keys) db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, updates[k])
    })()
    if ('scan_interval' in updates) reschedule()
    audit(db, userActor(req.user), 'settings_changed', Object.fromEntries(keys.map((k) => [k, body[k]])))
  }

  res.json(publicSettings(db))
})

export default router
