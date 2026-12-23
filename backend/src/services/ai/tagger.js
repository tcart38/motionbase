// Tags the app's queue with an AI provider, one video at a time, inside the MotionBase process.
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getDb } from '../../db/index.js'
import { claim, currentVideo, markDelivered, submit } from '../catalog/catalog.js'
import { buildTaxonomy } from '../taxonomy.js'
import { getStyleGuide } from '../agentOps.js'
import { ffmpegRaw } from '../frames.js'
import { getTranscript, hasAudio } from '../transcribe.js'
import { HttpError } from '../errors.js'
import { getApiKey, getConfig, notReady } from './config.js'
import { PROMPT_VERSION, SCHEMA, buildPrompt, tidy, transcriptText } from './prompt.js'
import { ProviderError, ask, sendsVideo } from './providers.js'
import { autoQueue } from './queue.js'

export const hooks = { wake: () => {} }
const AGENT = Object.freeze({ name: 'MotionBase AI', tokenId: null, internal: true })
const GEMINI_MAX = 2 * 1024 ** 3
const exec = promisify(execFile)

// Why the queue is not moving: { message, until } (until null = waits for a person). Lost on restart, on purpose.
let blocked = null
let failures = 0
let current = null // { file_id, abort }
export const engineState = () => ({ blocked: blocked && { ...blocked }, current: current?.file_id ?? null })
export function clearBlock() { blocked = null; failures = 0; hooks.wake() }
export const stopCurrent = () => current?.abort.abort()

function next(db) {
  return db
    .prepare(`SELECT i.run_id FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id WHERE r.app=1 AND r.state='active'
      AND (i.state='pending' OR (i.state='watching' AND i.expires<=?)) ORDER BY i.priority DESC,i.run_id,i.file_id LIMIT 1`)
    .get(Date.now())
}

const release = (db, lease) =>
  db.prepare("UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE lease=? AND state='watching'").run(lease)

// Evenly spaced, never more than two a second. Returned straight from ffmpeg, so nothing is cached on disk.
export async function sampleFrames(file, max) {
  const count = Math.max(1, Math.min(max, Math.ceil(file.duration * 2)))
  const frames = []
  for (let i = 0; i < count; i++) {
    const t = ((i + 0.5) * file.duration) / count
    const jpeg = await ffmpegRaw(['-ss', t.toFixed(3), '-i', file.filepath, '-frames:v', '1', '-vf', "scale='min(768,iw)':-2", '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1'])
    if (jpeg.length) frames.push({ ms: Math.round(t * 1000), jpeg })
  }
  if (!frames.length) throw new HttpError(422, 'No picture could be read from this video')
  return frames
}

async function withUpload(file, mime, fn) {
  if ((await stat(file.filepath)).size <= GEMINI_MAX) return fn({ path: file.filepath, mime })
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mb-proxy-'))
  try {
    const out = path.join(dir, 'proxy.mp4')
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', file.filepath, '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', out], { timeout: 6 * 3600 * 1000 })
    if ((await stat(out)).size > GEMINI_MAX) throw new HttpError(422, 'This video is too long to send to Gemini, even after shrinking it')
    return await fn({ path: out, mime: 'video/mp4' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function analyze(db, c, video, file, signal) {
  if (!(file.duration > 0)) throw new HttpError(422, 'MotionBase could not read how long this video is')
  const taxonomy = buildTaxonomy(db).categories
  const speech = await getTranscript(db, file).catch(() => null)
  const has_audio = speech?.status === 'no_audio' ? false : speech?.available ? true : await hasAudio(file.filepath)
  const run = (how, job) =>
    ask(c, getApiKey(db), { ...job, schema: SCHEMA, signal, prompt: buildPrompt({ video, taxonomy, styleGuide: getStyleGuide(db), how, transcript: transcriptText(speech) }) })
  const coverage = { source: 'sampled', duration_ms: Math.round(file.duration * 1000), has_audio, status: 'unverifiable' }
  let r
  if (sendsVideo(c)) {
    // About 600 frames at most, so a long video stays affordable; short clips get up to 4 a second.
    const fps = +Math.min(4, Math.max(0.1, 600 / file.duration)).toFixed(3)
    r = await withUpload(file, video.mime_type, (v) => run('Watch the attached video from start to end, with its sound.', { video: { ...v, fps } }))
    Object.assign(coverage, { method: 'video', frame_count: Math.max(1, Math.round(fps * file.duration)), audio_status: has_audio ? 'reviewed' : 'absent' })
  } else {
    const images = await sampleFrames(file, c.max_frames)
    r = await run(`You receive ${images.length} still frames spread evenly over the whole video, each with its time. Judge motion by comparing neighbouring frames, and do not claim anything the frames or the transcript do not show.`, { images })
    Object.assign(coverage, { method: 'frames', frame_count: images.length, audio_status: !has_audio ? 'absent' : speech?.status === 'ok' ? 'transcript' : 'unknown' })
  }
  return { ...tidy(r.answer, { video, taxonomy }), usage: r.usage, coverage }
}

// Returns false when the queue should stop for now.
export async function tagOne(db = getDb()) {
  const c = getConfig(db)
  const run = next(db)
  if (!run) return false
  const video = claim(db, run.run_id, AGENT, AGENT.name, '')
  if (video.status !== 'watch') return true
  const file = currentVideo(db, { file_id: video.file_id, revision: video.revision })
  const abort = new AbortController()
  current = { file_id: video.file_id, abort }
  // A long upload must not lose its place to the one-hour lease.
  const renew = setInterval(() => db.open && db.prepare("UPDATE catalog_items SET expires=? WHERE lease=? AND state='watching'").run(Date.now() + 3600000, video.lease), 600000)
  renew.unref()
  const base = { lease: video.lease, model: c.model, prompt_version: PROMPT_VERSION, methodology: sendsVideo(c) ? 'Whole file sent to the provider' : 'Sampled frames and transcript', dry_run: false }
  const fail = (code, message) => {
    try {
      submit(db, { ...base, outcome: 'failed', watched_full_video: false, evidence: String(message).slice(0, 1900), failure_code: code }, AGENT)
    } catch (err) {
      if (err.status !== 409) throw err // cancelled meanwhile: there is nothing left to record
    }
  }
  try {
    const { usage, ...answer } = await analyze(db, c, video, file, abort.signal)
    if (abort.signal.aborted) { release(db, video.lease); return false }
    markDelivered(db, video.lease)
    try {
      submit(db, { ...base, ...answer, ...(video.generate_moments ? {} : { moments: undefined }), usage, watched_full_video: false, outcome: answer.tags.length ? 'done' : 'review' }, AGENT)
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 400) throw err
      fail('schema', err.message)
    }
    failures = 0
  } catch (err) {
    if (!db.open) return false
    if (abort.signal.aborted) { release(db, video.lease); return false }
    if (err instanceof ProviderError && err.kind !== 'bad') {
      release(db, video.lease)
      blocked = { message: err.message, until: err.kind === 'auth' ? null : Date.now() + (err.retryMs ?? (err.kind === 'rate' ? 300000 : 60000)) }
      return false
    }
    // The video was changed, cancelled or marked "Never tag" while it was being analysed.
    if (err instanceof HttpError && err.status === 409) { release(db, video.lease); return true }
    if (!(err instanceof ProviderError || err instanceof HttpError)) console.error('Tagging failed:', err)
    fail(err instanceof ProviderError ? 'provider' : 'video_tool', err.message)
    if (++failures >= 3) {
      blocked = { message: 'Three videos in a row could not be tagged, so MotionBase stopped. Last reason: ' + err.message, until: null }
      return false
    }
  } finally {
    clearInterval(renew)
    current = null
  }
  return true
}

let busy = false, again = false
async function drain() {
  if (busy) { again = true; return }
  busy = true
  try {
    do {
      again = false
      const db = getDb()
      autoQueue(db)
      while (true) {
        const c = getConfig(db)
        if (c.engine !== 'api' || c.paused || notReady(db, c)) break
        if (blocked && (blocked.until === null || blocked.until > Date.now())) break
        blocked = null
        if (!(await tagOne(db))) break
      }
    } while (again)
  } catch (err) {
    console.error('Tagging queue:', err)
  } finally {
    busy = false
  }
}

export function startTagger() {
  // A restart in the middle of a video leaves its lease behind.
  getDb().prepare("UPDATE catalog_items SET state='pending',lease=NULL,expires=NULL WHERE state='watching' AND token_id IS NULL AND owner=?").run(AGENT.name)
  hooks.wake = () => { setImmediate(drain) }
  setInterval(drain, 15000).unref()
  drain()
}
