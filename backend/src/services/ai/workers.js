// Which worker containers have checked in, and the sign-in each one is going through. Kept in memory: a worker reports
// every few seconds. MotionBase never signs in itself: it shows the link and code of the official tool in the worker,
// and hands a pasted code to that worker once. Codes are never stored or logged.
import { HttpError } from '../errors.js'
import { WORKER_AIS, getConfig, setConfig } from './config.js'

const ONLINE_MS = 150000
const SIGN_IN_HOSTS = ['auth.openai.com', 'chatgpt.com', 'claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com']
const STATES = ['starting', 'waiting', 'checking', 'done', 'failed']
const seen = new Map()
const short = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
const online = (w) => Date.now() - w.at < ONLINE_MS

// A worker's token must not be able to send an administrator to any other page.
function signInUrl(v) {
  const url = typeof v === 'string' && v.length <= 2000 ? URL.parse(v) : null
  return url?.protocol === 'https:' && SIGN_IN_HOSTS.includes(url.hostname) ? url.href : null
}

function readLogin(v) {
  if (!v || !WORKER_AIS.includes(v.ai) || !STATES.includes(v.state)) return null
  return { ai: v.ai, state: v.state, url: signInUrl(v.url), code: short(v.code, 20) || null, error: short(v.error, 300) || null }
}

export function heartbeat(db, body, agent) {
  const name = short(body?.owner, 100).trim()
  if (!name) throw new HttpError(400, 'Send owner')
  const old = seen.get(name)
  if (old && online(old) && old.tokenId !== agent.tokenId) throw new HttpError(409, 'Another worker with this name is connected. Set WORKER_NAME.')
  if (!old && seen.size >= 20) seen.delete(seen.keys().next().value)
  const w = {
    state: '', detail: '', ...(old?.tokenId === agent.tokenId && old), name, token: agent.name, tokenId: agent.tokenId, at: Date.now(),
  }
  const report = { runner: short(body.runner, 40), model: short(body.model, 100), effort: short(body.effort, 20) }
  seen.set(name, w)
  if (body.service !== true) { // the tagging process itself
    if (!w.service) Object.assign(w, report)
    w.state = short(body.state, 20)
    w.detail = short(body.detail, 300)
    return { ok: true }
  }
  const { command } = w
  w.command = null
  w.service = true
  w.active = short(body.active, 40) || null
  w.signed_in = Object.fromEntries(Object.entries(body.signed_in ?? {}).slice(0, 5).map(([ai, on]) => [short(ai, 40), on === true]))
  if (!command) w.login = readLogin(body.login) // with a command under way this report is already out of date
  const all = getConfig(db).worker_runners
  const runner = Object.hasOwn(all, name) ? all[name] : null
  Object.assign(w, runner && runner !== report.runner ? { runner, model: '', effort: '' } : report)
  return { ok: true, runner, command: command ?? null }
}

export function controlWorker(db, name, action, { ai, code } = {}) {
  const w = seen.get(name)
  if (!w || !online(w)) throw new HttpError(409, 'This worker is not connected')
  if (!w.service) throw new HttpError(409, 'Update the worker container first')
  if (['use', 'sign-in'].includes(action) && !WORKER_AIS.includes(ai)) throw new HttpError(400, 'Choose codex or claude')
  if (action === 'use') {
    setConfig(db, { worker_runners: { ...getConfig(db).worker_runners, [name]: ai } })
    if (w.runner !== ai) Object.assign(w, { runner: ai, model: '', effort: '' })
  } else if (action === 'sign-in') {
    w.command = { type: 'sign-in', ai }
    w.login = { ai, state: 'starting' }
  } else if (action === 'code') {
    const value = typeof code === 'string' ? code.trim() : ''
    if (!/^[\x21-\x7e]{4,2000}$/.test(value)) throw new HttpError(400, 'Paste the whole code from the sign-in page')
    if (w.login?.state !== 'waiting') throw new HttpError(409, 'This sign-in is no longer waiting for a code. Start again.')
    w.command = { type: 'code', code: value }
    w.login = { ...w.login, state: 'checking' }
  } else if (action === 'cancel') {
    w.command = { type: 'cancel' }
    w.login = null
  } else throw new HttpError(404, 'Unknown action')
}

export const workers = () => [...seen.values()].map(({ at, tokenId, command, ...w }) => ({ ...w, seconds_ago: Math.round((Date.now() - at) / 1000), online: online({ at }) }))
