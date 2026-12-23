// How MotionBase tags videos by itself. Settings live in `settings` under one key; the API key lives in `secrets`
// and is never returned.
import { HttpError } from '../errors.js'

const KEY = 'ai_config'
const SECRET = 'ai_api_key'

export const NAMING_RULE =
  '"<Brand> - <Short description>" in title case, for example "Acme - SaaS Product Animation Showreel". Name a brand only with direct evidence in the video (a logo, an end card or a credit); otherwise use only the short description. Keep it under 80 characters.'

export const PROVIDERS = {
  gemini: { label: 'Google Gemini', base_url: 'https://generativelanguage.googleapis.com', needs_key: true },
  openai: { label: 'OpenAI', base_url: 'https://api.openai.com/v1', needs_key: true },
  anthropic: { label: 'Anthropic Claude', base_url: 'https://api.anthropic.com', needs_key: true },
  local: { label: 'Local or other OpenAI-compatible server', base_url: '', needs_key: false },
}

export const WORKER_AIS = ['codex', 'claude'] // the ones a worker can sign in to from the settings page

const DEFAULTS = {
  engine: 'off', // off | api | worker
  provider: 'gemini',
  base_url: '',
  model: '',
  max_frames: 40,
  worker_ai: {}, // { codex: { model, effort }, ... } for the worker container; empty means the worker's own default
  worker_runners: {}, // { "<worker name>": "codex" | "claude" }: which AI a worker container uses
  auto_tag: false,
  auto_after_id: 0, // only videos added after auto tagging was turned on are picked up by themselves
  paused: false,
  rename: true,
  naming_rule: NAMING_RULE,
  background: true, // transcripts and scene cuts
}

export function getConfig(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(KEY)
  return { ...DEFAULTS, ...(row && JSON.parse(row.value)) }
}

export const getApiKey = (db) => db.prepare('SELECT value FROM secrets WHERE name=?').get(SECRET)?.value ?? null

export const baseUrl = (c) => (c.base_url || PROVIDERS[c.provider].base_url).replace(/\/+$/, '')

// What stops tagging from working at all, in words for the settings page. Null when ready.
export function notReady(db, c = getConfig(db)) {
  if (c.engine === 'off') return 'Choose how videos get tagged in Settings → AI.'
  if (c.engine === 'worker') return null
  if (!c.model) return 'Choose a model in Settings → AI.'
  if (!baseUrl(c)) return 'Enter the address of your AI server in Settings → AI.'
  if (PROVIDERS[c.provider].needs_key && !getApiKey(db)) return 'Add an API key in Settings → AI.'
  return null
}

export function publicConfig(db) {
  const { auto_after_id, ...c } = getConfig(db)
  return { ...c, has_key: !!getApiKey(db), not_ready: notReady(db), default_naming_rule: NAMING_RULE, providers: PROVIDERS }
}

const bool = (v) => typeof v === 'boolean'
const str = (max) => (v) => typeof v === 'string' && v.length <= max
const choice = (c) => c && typeof c === 'object' && Object.keys(c).every((k) => ['model', 'effort'].includes(k)) &&
  /^([\w][\w.:/@[\]-]{0,99})?$/.test(c.model ?? '') && ['', 'low', 'medium', 'high', 'xhigh'].includes(c.effort ?? '')
const RULES = {
  worker_runners: (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 20 && Object.values(v).every((ai) => WORKER_AIS.includes(ai)),
  worker_ai: (v) => v && typeof v === 'object' && !Array.isArray(v) &&
    Object.entries(v).every(([k, c]) => ['codex', 'claude', 'gemini', 'command'].includes(k) && choice(c)),
  engine: (v) => ['off', 'api', 'worker'].includes(v),
  provider: (v) => Object.hasOwn(PROVIDERS, v),
  base_url: (v) => v === '' || (str(500)(v) && /^https?:$/.test(URL.parse(v)?.protocol ?? '')),
  model: str(100),
  max_frames: (v) => Number.isInteger(v) && v >= 4 && v <= 100,
  auto_tag: bool,
  paused: bool,
  rename: bool,
  naming_rule: str(2000),
  background: bool,
}

export function setConfig(db, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected an object')
  const { api_key, ...changes } = body
  for (const [k, v] of Object.entries(changes))
    if (!RULES[k]?.(v)) throw new HttpError(400, RULES[k] ? 'Invalid value for ' + k : 'Unknown AI setting ' + k)
  if (api_key !== undefined && (typeof api_key !== 'string' || api_key.length > 1000 || /[^\x21-\x7e]/.test(api_key.trim())))
    throw new HttpError(400, 'That API key contains characters a key cannot have')
  return db.transaction(() => {
    const old = getConfig(db)
    const next = { ...old, ...changes }
    for (const k of ['base_url', 'model', 'naming_rule']) next[k] = next[k].trim()
    if (!next.naming_rule) next.naming_rule = NAMING_RULE
    if (next.auto_tag && !old.auto_tag)
      next.auto_after_id = db.prepare('SELECT coalesce(max(id),0) n FROM files').get().n
    db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(KEY, JSON.stringify(next))
    // A stored key must never be sent to a different server than the one it was entered for.
    const moved = next.provider !== old.provider || baseUrl(next) !== baseUrl(old)
    if (api_key?.trim()) db.prepare('INSERT OR REPLACE INTO secrets(name,value) VALUES(?,?)').run(SECRET, api_key.trim())
    else if (moved || api_key !== undefined) db.prepare('DELETE FROM secrets WHERE name=?').run(SECRET)
    return publicConfig(db)
  })()
}
