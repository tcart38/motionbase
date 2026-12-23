import { HttpError } from '../errors.js'

function gaps(windows, duration, modality, reported = []) {
  let cursor = 0
  const missing = []
  for (const w of [...windows].sort((a, b) => a.start_ms - b.start_ms)) {
    if (!w[modality] || !w.pagination_complete || (modality === 'frames' && w.frame_count === 0)) continue
    if (w.start_ms > cursor) missing.push({ start_ms: cursor, end_ms: w.start_ms })
    cursor = Math.max(cursor, w.end_ms)
  }
  if (cursor < duration) missing.push({ start_ms: cursor, end_ms: duration })
  // The tool can report a partial audio sample interval inside a returned window.
  assert(Array.isArray(reported) && reported.length <= 5000)
  for (const g of reported) {
    assert(
      g &&
        Number.isSafeInteger(g.start_ms) &&
        Number.isSafeInteger(g.end_ms) &&
        g.start_ms >= 0 &&
        g.end_ms > g.start_ms &&
        g.end_ms <= duration,
    )
    missing.push({ start_ms: g.start_ms, end_ms: g.end_ms })
  }
  const merged = []
  for (const gap of missing.sort((a, b) => a.start_ms - b.start_ms)) {
    const prev = merged.at(-1)
    if (prev && prev.end_ms >= gap.start_ms) prev.end_ms = Math.max(prev.end_ms, gap.end_ms)
    else merged.push(gap)
  }
  // Container duration often runs a frame or two past the last decodable frame/audio sample.
  const tail = merged.at(-1)
  if (tail && tail.end_ms === duration && tail.end_ms - tail.start_ms <= TAIL_TOLERANCE_MS) merged.pop()
  return merged
}
export const TAIL_TOLERANCE_MS = 100
const assert = (ok, message = 'Invalid coverage record') => {
  if (!ok) throw new HttpError(400, message)
}

// The server checks internal consistency and original duration. Only a trusted
// client can observe tool events. Even then, delivery cannot prove perception.
export function coverageRecord(input, duration, failed, required, allowSampled = false) {
  if (input == null) {
    assert(!required || failed, 'A coverage record is required')
    return null
  }
  if (input.source === 'sampled') {
    const { duration_ms, has_audio = null, audio_status = 'unknown', method, frame_count } = input
    assert(allowSampled, 'Sampled frames are not accepted for this run')
    assert(Number.isSafeInteger(duration_ms) && duration_ms > 0 && [true, false, null].includes(has_audio))
    assert(['absent', 'transcript', 'reviewed', 'unknown'].includes(audio_status) && ['frames', 'video'].includes(method))
    assert(Number.isSafeInteger(frame_count) && frame_count > 0)
    return { duration_ms, has_audio, audio_status, source: 'sampled', method, frame_count, status: 'unverifiable', windows: [], failures: [], uncovered: [], audio_uncovered: [] }
  }
  const { duration_ms, has_audio, audio_status, source, windows, failures = [] } = input
  assert(Number.isSafeInteger(duration_ms) && duration_ms > 0 && [true, false, null].includes(has_audio))
  assert(['absent', 'reviewed', 'silent', 'unsupported', 'unknown', 'incomplete'].includes(audio_status))
  assert(['model', 'cli'].includes(source) && ['complete', 'incomplete', 'unverifiable'].includes(input.status))
  assert(
    Array.isArray(windows) &&
      windows.length <= 5000 &&
      Array.isArray(failures) &&
      failures.length <= 50 &&
      failures.every((s) => typeof s === 'string' && s.length <= 250),
  )
  const compact = windows.map((w) => {
    assert(
      w &&
        Number.isSafeInteger(w.start_ms) &&
        Number.isSafeInteger(w.end_ms) &&
        w.start_ms >= 0 &&
        w.start_ms < w.end_ms &&
        w.end_ms <= duration_ms,
      'Invalid coverage window',
    )
    const { start_ms, end_ms, frames, audio, fps, pages, pagination_complete, detail = false, frame_count } = w
    assert([frames, audio, pagination_complete, detail].every((v) => typeof v === 'boolean'))
    assert(Number.isFinite(fps) && fps > 0 && Number.isSafeInteger(pages) && pages > 0)
    assert(frame_count === undefined || (Number.isSafeInteger(frame_count) && frame_count >= 0))
    return { start_ms, end_ms, frames, audio, fps, pages, pagination_complete, detail, frame_count }
  })
  const expected = duration > 0 ? Math.round(duration * 1000) : null
  const uncovered = gaps(compact, duration_ms, 'frames', input.uncovered)
  const audio_uncovered = has_audio ? gaps(compact, duration_ms, 'audio', input.audio_uncovered) : []
  const needAudio = has_audio && audio_status !== 'unsupported'
  const incomplete =
    input.status === 'incomplete' ||
    (expected != null && expected !== duration_ms) ||
    uncovered.length ||
    compact.some((w) => !w.pagination_complete) ||
    (has_audio === false && audio_status !== 'absent') ||
    audio_status === 'incomplete' ||
    (needAudio && (audio_uncovered.length || !['reviewed', 'silent'].includes(audio_status)))
  assert(failed || !incomplete, 'Incomplete video or audio coverage. Report failed.')
  const measured =
    source === 'cli' &&
    expected != null &&
    has_audio !== null &&
    audio_status !== 'unsupported' &&
    compact.every((w) => !w.frames || w.frame_count > 0)
  const status = incomplete ? 'incomplete' : measured && input.status === 'complete' ? 'complete' : 'unverifiable'
  return {
    duration_ms,
    has_audio,
    audio_status,
    source,
    status,
    windows: compact,
    failures,
    uncovered,
    audio_uncovered,
  }
}
