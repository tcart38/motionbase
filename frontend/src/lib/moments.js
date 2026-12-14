// Pure helpers for moments (times are whole milliseconds on media time). No imports, so the backend test
// suite can load this file directly.

export const RANGE_PARAMS = ['start_ms', 'end_ms']

/** 18230 -> "0:18.230"; 3723450 -> "1:02:03.450" */
export function formatMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0:00.000'
  const total = Math.round(ms)
  const h = Math.floor(total / 3_600_000)
  const m = Math.floor((total % 3_600_000) / 60_000)
  const s = Math.floor((total % 60_000) / 1000)
  const msPart = String(total % 1000).padStart(3, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${msPart}` : `${m}:${String(s).padStart(2, '0')}.${msPart}`
}

/** "18.23", "0:18.23", "1:02:03.5" -> ms, or null when it is not a time. */
export function parseTime(text) {
  const t = String(text ?? '').trim()
  if (!/^\d+(:\d{1,2}){0,2}(\.\d{1,3})?$/.test(t)) return null
  const [clock, frac = ''] = t.split('.')
  const parts = clock.split(':').map(Number)
  if (parts.length > 1 && parts.slice(1).some((n) => n > 59)) return null
  let secs = 0
  for (const p of parts) secs = secs * 60 + p
  return secs * 1000 + Number(frac.padEnd(3, '0'))
}

/** Clamp a range into the clip. Returns { start, end } (ints) or null when nothing sensible is left. */
export function clampRange(start, end, durationMs) {
  const s = Number(start), e = Number(end)
  if (!Number.isFinite(s) || !Number.isFinite(durationMs) || durationMs <= 0) return null
  if (Math.round(s) >= durationMs) return { start: Math.max(0, durationMs - 1), end: null } // starts past the end: just show the last frame
  const a = Math.max(0, Math.round(s))
  const b = Number.isFinite(e) ? Math.min(Math.round(e), durationMs) : null
  if (b != null && b <= a) return { start: a, end: null }
  return { start: a, end: b }
}

/** start_ms / end_ms from URL search params (strings) -> { start, end|null } or null. Not yet clamped to the clip. */
export function readRangeParams(params) {
  const get = (k) => { const v = params.get(k); return v != null && /^\d+$/.test(v) ? Number(v) : null }
  const start = get('start_ms'), end = get('end_ms')
  if (start == null) return null
  return { start, end }
}

/** Same params without the range, for next / previous / back (a range belongs to one clip). */
export function withoutRange(params) {
  const next = new URLSearchParams(params)
  for (const k of RANGE_PARAMS) next.delete(k)
  return next
}

/** Parse a "start - end" pair typed by a person; returns { start, end } or { error }. */
export function checkTimes(startText, endText, durationMs) {
  const start = parseTime(startText), end = parseTime(endText)
  if (start == null) return { error: 'Start is not a time (try 0:18.230)' }
  if (end == null) return { error: 'End is not a time (try 0:19.170)' }
  if (end <= start) return { error: 'End must be after start' }
  if (durationMs && end > durationMs) return { error: `End is past the end of the clip (${formatMs(durationMs)})` }
  return { start, end }
}
