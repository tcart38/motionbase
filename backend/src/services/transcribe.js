// Optional speech-to-text for clips with talking, using a LOCAL whisper install (nothing leaves the server).
// Backends, auto-detected in this order (or force one with TRANSCRIBE_BACKEND):
//   whisper.cpp     WHISPER_CPP_BIN (e.g. whisper-cli) + WHISPER_MODEL (path to a ggml model)
//   faster-whisper  python3 with the faster_whisper module;      model name in WHISPER_MODEL (default "base")
//   whisper         python3 with openai-whisper (module whisper); model name in WHISPER_MODEL (default "base")
// Results are cached per file in the transcripts table. Clips without an audio stream are cached as "no audio".
import { execFile } from 'child_process'
import { promisify } from 'util'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { HttpError } from './errors.js'

const execFileAsync = promisify(execFile)
export const hooks = { run: (cmd, args, opts = {}) => execFileAsync(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 3600000, ...opts }) }

const model = () => process.env.WHISPER_MODEL || 'base'
const maxSeconds = () => Number(process.env.TRANSCRIBE_MAX_SECONDS || 1800)

let detected
export function resetDetection() { detected = undefined }
export async function detectBackend() {
  detected ??= (async () => {
    const forced = process.env.TRANSCRIBE_BACKEND
    const ok = async (cmd, args) => { try { await hooks.run(cmd, args, { timeout: 20000 }); return true } catch { return false } }
    const cpp = process.env.WHISPER_CPP_BIN
    if ((!forced || forced === 'whisper.cpp') && cpp && process.env.WHISPER_MODEL && await fs.stat(process.env.WHISPER_MODEL).then(s => s.isFile() && s.size > 0, () => false) && await ok(cpp, ['--help'])) return 'whisper.cpp'
    if ((!forced || forced === 'faster-whisper') && await ok('python3', ['-c', 'import faster_whisper'])) return 'faster-whisper'
    if ((!forced || forced === 'whisper') && await ok('python3', ['-c', 'import whisper'])) return 'whisper'
    return null
  })()
  return detected
}

export const SETUP_HINT = 'No local speech-to-text is installed on the MotionBase server. Install one of: whisper.cpp (set WHISPER_CPP_BIN and WHISPER_MODEL), `pip install faster-whisper`, or `pip install openai-whisper` (set WHISPER_MODEL to a model name such as base or small), then restart. See docs/MCP.md.'

export async function hasAudio(filepath) {
  try {
    const { stdout } = await hooks.run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', filepath], { timeout: 30000 })
    return String(stdout).trim().length > 0
  } catch { return false }
}

const FW_SCRIPT = `
import sys, json
from faster_whisper import WhisperModel
m = WhisperModel(sys.argv[2], compute_type="int8")
segs, info = m.transcribe(sys.argv[1], vad_filter=True)
out = [{"start": s.start, "end": s.end, "text": s.text.strip()} for s in segs]
print(json.dumps({"language": info.language, "segments": out}))
`

async function run(backend, wav, dir) {
  if (backend === 'whisper.cpp') {
    const base = path.join(dir, 'out')
    await hooks.run(process.env.WHISPER_CPP_BIN, ['-m', process.env.WHISPER_MODEL, '-f', wav, '-oj', '-of', base])
    const j = JSON.parse(await fs.readFile(`${base}.json`, 'utf8'))
    return { language: j.result?.language ?? null, segments: (j.transcription || []).map((s) => ({ start: s.offsets.from / 1000, end: s.offsets.to / 1000, text: String(s.text).trim() })) }
  }
  if (backend === 'faster-whisper') {
    const { stdout } = await hooks.run('python3', ['-c', FW_SCRIPT, wav, model()])
    return JSON.parse(String(stdout).trim().split('\n').pop())
  }
  await hooks.run('python3', ['-m', 'whisper', wav, '--model', model(), '--output_format', 'json', '--output_dir', dir, '--verbose', 'False'])
  const j = JSON.parse(await fs.readFile(path.join(dir, `${path.basename(wav, '.wav')}.json`), 'utf8'))
  return { language: j.language ?? null, segments: (j.segments || []).map((s) => ({ start: s.start, end: s.end, text: String(s.text).trim() })) }
}

// Whisper marks sound without words as "[MUSIC]", "(upbeat music)", "*laughs*" or "♪". Nobody says those.
export const spoken = (segments) => segments.filter((s) => /[\p{L}\p{N}]/u.test(s.text.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, '')))

function shape(row, { start, end, cached }) {
  let segments = spoken(row.segments_json ? JSON.parse(row.segments_json) : [])
  const text = segments.map((s) => s.text).join(' ').trim()
  if (start !== undefined || end !== undefined) segments = segments.filter((s) => s.end >= (start ?? 0) && s.start <= (end ?? Infinity))
  return {
    available: true, status: row.has_speech ? (text ? 'ok' : 'no_speech_detected') : 'no_audio',
    cached, language: row.language, model: row.model,
    text: start !== undefined || end !== undefined ? segments.map((s) => s.text).join(' ') : text,
    segments: segments.map((s) => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), text: s.text })),
  }
}

const inflight = new Map()

// What the web player shows without starting anything: a cached transcript, or why there is none yet.
export async function peekTranscript(db, file) {
  const row = db.prepare('SELECT * FROM transcripts WHERE file_id = ? AND media_rev = ?').get(file.id, file.media_rev)
  if (inflight.has(file.id)) return { status: 'running' }
  if (row) return shape(row, { cached: true })
  return (await detectBackend()) ? { status: 'none' } : { available: false, status: 'unavailable', reason: SETUP_HINT }
}

// The background job, the tagger and a person can all ask for the same clip at once; transcribe it one time.
export async function getTranscript(db, file, options = {}) {
  const key = file.id
  while (inflight.has(key)) await inflight.get(key).catch(() => {})
  const job = transcribe(db, file, options)
  inflight.set(key, job)
  try { return await job } finally { inflight.delete(key) }
}

// { start?, end? } filter the segments returned (the whole clip is always transcribed and cached).
async function transcribe(db, file, { refresh = false, start, end } = {}) {
  if (file.file_type !== 'video') throw new HttpError(400, 'Only videos have audio')
  const filter = { start, end }
  if (!refresh) {
    const row = db.prepare('SELECT * FROM transcripts WHERE file_id = ?').get(file.id)
    // A transcript made from an earlier revision of the file (replaced at the same path) is stale.
    if (row && row.media_rev === (file.media_rev ?? 1)) return shape(row, { ...filter, cached: true })
  }
  if (!(await hasAudio(file.filepath))) {
    db.prepare("INSERT OR REPLACE INTO transcripts (file_id, text, segments_json, has_speech, model, media_rev) VALUES (?, '', '[]', 0, NULL, ?)").run(file.id, file.media_rev ?? 1)
    return shape(db.prepare('SELECT * FROM transcripts WHERE file_id = ?').get(file.id), { ...filter, cached: false })
  }
  const backend = await detectBackend()
  if (!backend) return { available: false, status: 'unavailable', reason: SETUP_HINT }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-transcribe-'))
  try {
    const wav = path.join(dir, 'audio.wav')
    await hooks.run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', file.filepath, '-vn', '-ac', '1', '-ar', '16000', '-t', String(maxSeconds()), wav], { timeout: 600000 })
    const r = await run(backend, wav, dir)
    const segments = spoken(r.segments)
    const text = segments.map((s) => s.text).join(' ').trim()
    db.prepare('INSERT OR REPLACE INTO transcripts (file_id, text, segments_json, language, model, has_speech, media_rev) VALUES (?, ?, ?, ?, ?, 1, ?)')
      .run(file.id, text, JSON.stringify(segments), r.language ?? null, `${backend}:${model()}`, file.media_rev ?? 1)
  } catch (err) {
    throw new HttpError(502, `Transcription failed (${backend}): ${String(err.stderr || err.message).slice(0, 300)}`)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
  return shape(db.prepare('SELECT * FROM transcripts WHERE file_id = ?').get(file.id), { ...filter, cached: false })
}
