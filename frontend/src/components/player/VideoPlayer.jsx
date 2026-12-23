import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  RiPlayFill, RiPauseFill, RiVolumeUpFill, RiVolumeMuteFill, RiVolumeDownFill, RiFullscreenLine,
  RiFullscreenExitLine, RiSkipBackMiniFill, RiSkipForwardMiniFill, RiRepeatLine, RiSpeedLine,
  RiBookmarkLine, RiPlayCircleLine, RiRepeatOneLine, RiStackLine,
} from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Slider } from '@/components/ui/slider.jsx'
import { Toggle } from '@/components/ui/toggle.jsx'
import { Kbd } from '@/components/ui/kbd.jsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.jsx'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu.jsx'
import { cn } from '@/lib/utils.js'
import { streamUrl } from '@/api/client.js'
import { clampRange, formatMs } from '@/lib/moments.js'

export const RATES = [0.25, 0.5, 1, 1.5, 2]
const frameKeys = { ',': -1, '<': -1, PageUp: -1, '.': 1, '>': 1, PageDown: 1 }

function frameAt(time, duration, fps) {
  const last = Math.max(0, Math.ceil(duration * fps - 0.0001) - 1)
  return Math.min(last, Math.floor(time * fps + 0.0001))
}

const VOLUME_KEY = 'player:volume'
const MUTED_KEY = 'player:muted'
const HIDDEN_ROWS_KEY = 'player:hidden-rows'

function readStorage(key) { try { return localStorage.getItem(key) } catch { return null } }
function writeStorage(key, v) { try { localStorage.setItem(key, v) } catch { /* ignore */ } }

export function formatTime(secs) {
  if (!Number.isFinite(secs)) return '0:00'
  const m = Math.floor(secs / 60)
  const s = Math.floor(secs % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

function Tip({ label, keys, children }) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent>
        {label} {keys && <Kbd className="ml-1">{keys}</Kbd>}
      </TooltipContent>
    </Tooltip>
  )
}

const span = (start, end, duration) => ({ left: `${start / duration / 10}%`, width: `${Math.max(0.4, (end - start) / duration / 10)}%` })

// Pointer shortcuts only: the same places are reachable by keyboard in the Transcript and Moments tabs and with the seek bar.
function Lanes({ lanes, duration, onSeek }) {
  return (
    <div className="space-y-1 pt-0.5" aria-hidden="true">
      {lanes.map(({ label, cuts, ranges }) => {
        const edges = cuts && [0, ...cuts.filter((c) => c > 0 && c < duration * 1000), duration * 1000]
        const parts = edges ? edges.slice(0, -1).map((start, i) => ({ start, end: edges[i + 1], title: `Scene ${i + 1}` })) : ranges
        return (
          <div key={label} className="relative h-3">
            {parts.map((p, i) => (
              <div
                key={i}
                title={`${label}: ${p.title} (${formatTime(p.start / 1000)})`}
                onClick={() => onSeek(p.start)}
                className={cn('absolute h-full cursor-pointer rounded-[2px] border-l border-black transition-colors',
                  { Scenes: 'bg-white/20 hover:bg-white/45', Speech: 'bg-success/70 hover:bg-success', Moments: 'bg-primary/70 hover:bg-primary' }[label])}
                style={span(p.start, p.end, duration)}
              />
            ))}
            <span className="pointer-events-none absolute left-1 top-0 text-[0.625rem] leading-3 text-white [text-shadow:0_0_2px_black,0_0_2px_black]">{label}</span>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Video player. Fills its parent (give the parent a height) and letterboxes the clip.
 * Shortcuts (when no text field or menu has focus):
 *   Space / K play-pause · M mute · F fullscreen · , and . or PgUp/PgDn step a frame · ← → step when paused, seek 5 s during playback
 *   [ and ] slower / faster · L loop
 * `reservedKeys` (lowercase) lists keys the host page binds itself, which the player then ignores.
 *
 * Moments (only when `moments` is given): I / O mark in / out, P plays the selection, Save moment hands it to the host.
 *   moments = { selection: {start, end}|null (ms), onSelect(sel), onSave(),
 *               startRange: {start, end|null} (deep link: seek there on load, play the range once) }
 * `lanes` = [{ label: 'Scenes', cuts: [ms] } | { label: 'Speech' | 'Moments', ranges: [{ start, end, title }] }] draws rows under the seek bar.
 * `controllerRef` receives { currentMs(), seekMs(ms), playRange(startMs, endMs, { loop }) } for the host's moments panel.
 * A range stops at its out point (or loops back to its in point), at the current speed.
 */
export default function VideoPlayer({ file, className, autoPlay = true, reservedKeys, moments, lanes, controllerRef }) {
  const containerRef = useRef(null)
  const videoRef = useRef(null)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [scrub, setScrub] = useState(null)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(() => {
    const saved = parseFloat(readStorage(VOLUME_KEY))
    return Number.isFinite(saved) ? Math.max(0, Math.min(1, saved)) : 1
  })
  const [muted, setMuted] = useState(() => readStorage(MUTED_KEY) === '1')
  const [hiddenRows, setHiddenRows] = useState(() => (readStorage(HIDDEN_ROWS_KEY) || '').split(',').filter(Boolean))
  const [rate, setRate] = useState(1)
  const [loop, setLoop] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [error, setError] = useState(false)
  const [loopSel, setLoopSel] = useState(false)
  const rangeRef = useRef(null) // { start, end, loop } in ms while a range is playing
  const momentsRef = useRef(moments)
  momentsRef.current = moments
  const loopSelRef = useRef(false)
  loopSelRef.current = loopSel

  const fps = file?.fps > 0 ? file.fps : 30

  // A new <video> source resets playback state and re-applies the saved volume.
  useEffect(() => {
    setPlaying(false); setCurrentTime(0); setDuration(0); setRate(1); setError(false); setScrub(null); rangeRef.current = null
    const v = videoRef.current
    if (v) { v.volume = volume; v.muted = muted; v.playbackRate = 1 }
  }, [file?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const h = () => setFullscreen(document.fullscreenElement === containerRef.current)
    document.addEventListener('fullscreenchange', h)
    return () => document.removeEventListener('fullscreenchange', h)
  }, [])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) v.play().catch(() => {}); else v.pause()
  }, [])

  const seekBy = useCallback((delta) => {
    const v = videoRef.current
    if (!v || !Number.isFinite(v.duration)) return
    v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + delta))
  }, [])

  const stepFrame = useCallback((dir) => {
    const v = videoRef.current
    if (!v || !Number.isFinite(v.duration) || !v.duration) return
    rangeRef.current = null
    v.pause()
    const frame = frameAt(v.currentTime, v.duration, fps)
    const next = Math.max(0, Math.min(frameAt(v.duration, v.duration, fps), frame + dir))
    // A seek exactly on a frame boundary can round down to the previous frame.
    const target = next === 0 ? 0 : (next + 0.1) / fps
    v.currentTime = Math.min(target, v.duration)
    setScrub(null)
    setCurrentTime(v.currentTime)
  }, [fps])

  const navigateTime = useCallback((e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || reservedKeys?.includes(e.key.toLowerCase())) return false
    const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
    if (Object.hasOwn(frameKeys, e.key)) stepFrame(frameKeys[e.key])
    else if (dir && !e.shiftKey && videoRef.current?.paused) stepFrame(dir)
    else if (dir) seekBy(dir * (e.shiftKey ? 1 : 5))
    else return false
    e.preventDefault()
    return true
  }, [reservedKeys, seekBy, stepFrame])

  const toggleMute = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    const next = !v.muted
    v.muted = next
    setMuted(next)
    writeStorage(MUTED_KEY, next ? '1' : '0')
  }, [])

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen()
    else containerRef.current?.requestFullscreen?.()
  }, [])

  const changeRate = useCallback((r) => {
    setRate(r)
    if (videoRef.current) videoRef.current.playbackRate = r
  }, [])

  const stepRate = useCallback((dir) => {
    setRate((cur) => {
      const i = RATES.indexOf(cur)
      const next = RATES[Math.max(0, Math.min(RATES.length - 1, (i === -1 ? RATES.indexOf(1) : i) + dir))]
      if (videoRef.current) videoRef.current.playbackRate = next
      return next
    })
  }, [])

  // ----- ranges: play from `start` to `end` (stop or loop), checked every video frame where the browser says so
  const stopRange = useCallback(() => { rangeRef.current = null }, [])
  const watchRange = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    const tick = () => {
      const r = rangeRef.current
      if (!r || !videoRef.current) return
      const el = videoRef.current
      if (el.currentTime * 1000 >= r.end) {
        if (r.loop) el.currentTime = r.start / 1000
        else { el.pause(); el.currentTime = r.end / 1000; rangeRef.current = null; return }
      }
      if (typeof el.requestVideoFrameCallback === 'function') el.requestVideoFrameCallback(tick)
      else requestAnimationFrame(tick)
    }
    if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(tick)
    else requestAnimationFrame(tick)
  }, [])
  const playRange = useCallback((start, end, { loop = false } = {}) => {
    const v = videoRef.current
    if (!v || !Number.isFinite(v.duration)) return
    const c = clampRange(start, end, Math.round(v.duration * 1000))
    if (!c) return
    v.currentTime = c.start / 1000
    if (c.end == null) { rangeRef.current = null; return }
    rangeRef.current = { start: c.start, end: c.end, loop }
    v.play().catch(() => {})
    watchRange()
  }, [watchRange])

  useEffect(() => {
    if (!controllerRef) return undefined
    controllerRef.current = {
      currentMs: () => Math.round((videoRef.current?.currentTime || 0) * 1000),
      durationMs: () => Math.round((videoRef.current?.duration || 0) * 1000),
      seekMs: (ms) => { const v = videoRef.current; if (v && Number.isFinite(v.duration)) { rangeRef.current = null; v.currentTime = Math.max(0, Math.min(ms / 1000, v.duration)) } },
      playRange,
    }
    return () => { controllerRef.current = null }
  }, [controllerRef, playRange])

  const markIn = useCallback(() => {
    const m = momentsRef.current, v = videoRef.current
    if (!m || !v) return
    const t = Math.round(v.currentTime * 1000)
    const end = m.selection?.end != null && m.selection.end > t ? m.selection.end : null
    m.onSelect({ start: t, end })
  }, [])
  const markOut = useCallback(() => {
    const m = momentsRef.current, v = videoRef.current
    if (!m || !v) return
    const t = Math.round(v.currentTime * 1000)
    const start = m.selection?.start ?? 0
    if (t <= start) { m.onSelect({ start: m.selection?.start ?? null, end: null }); return }
    m.onSelect({ start, end: t })
  }, [])
  const playSelection = useCallback(() => {
    const sel = momentsRef.current?.selection
    if (sel?.start != null && sel?.end != null) playRange(sel.start, sel.end, { loop: loopSelRef.current })
  }, [playRange])

  useEffect(() => {
    const onKey = (e) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target
      if (t instanceof HTMLElement) {
        if (t.closest('input, textarea, select, [contenteditable=true], [role=menu], [role=listbox], [role=dialog]:not(:has(video))')) return
        if (t.closest('button, [role=slider]') && (e.key === ' ' || e.key === 'Enter')) return // let focused controls handle it
      }
      if (navigateTime(e)) return
      const handlers = {
        ' ': togglePlay, k: togglePlay, m: toggleMute, f: toggleFullscreen, l: () => setLoop((v) => !v),
        '[': () => stepRate(-1), ']': () => stepRate(1),
        ...(momentsRef.current ? { i: markIn, o: markOut, p: playSelection } : {}),
      }
      if (reservedKeys?.includes(e.key.toLowerCase())) return
      if (e.key === 'M') return // Shift+M opens the folder picker on the Player page
      const fn = handlers[e.key] || handlers[e.key.toLowerCase?.()]
      if (fn) { e.preventDefault(); fn() }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [togglePlay, toggleMute, toggleFullscreen, navigateTime, stepRate, reservedKeys, markIn, markOut, playSelection])

  if (!file || file.file_type !== 'video') return null

  const shown = scrub ?? currentTime
  const shownLanes = lanes?.filter((l) => !hiddenRows.includes(l.label))
  const VolIcon = muted || volume === 0 ? RiVolumeMuteFill : volume < 0.5 ? RiVolumeDownFill : RiVolumeUpFill

  return (
    <div
      ref={containerRef}
      className={cn('flex size-full min-h-0 flex-col overflow-hidden rounded-xl bg-black text-white', fullscreen && 'rounded-none', className)}
    >
      <div className="relative min-h-0 flex-1">
        <video
          ref={videoRef}
          key={file.id}
          src={streamUrl(file.id)}
          className="size-full cursor-pointer object-contain"
          preload="metadata"
          playsInline
          loop={loop}
          aria-label={file.filename}
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onSeeking={() => { const r = rangeRef.current, v = videoRef.current; if (r && v && (v.currentTime * 1000 < r.start - 80 || v.currentTime * 1000 > r.end + 80)) rangeRef.current = null }}
          onTimeUpdate={() => setCurrentTime(videoRef.current?.currentTime || 0)}
          onLoadedMetadata={() => {
            const v = videoRef.current
            if (!v) return
            setDuration(v.duration || 0)
            v.volume = volume; v.muted = muted
            const link = momentsRef.current?.startRange
            const c = link ? clampRange(link.start, link.end, Math.round((v.duration || 0) * 1000)) : null
            if (c) {
              if (c.end != null) playRange(c.start, c.end)
              else v.currentTime = c.start / 1000
              return
            }
            if (autoPlay) v.play().catch(() => {})
          }}
          onError={() => setError(true)}
        />
        {error && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-4 text-center text-xs text-white/80">
            This file could not be played in the browser. You can still download it.
          </div>
        )}
      </div>

      <div className="dark @container space-y-1.5 bg-black px-3 pb-2 pt-2.5">
        <div className="relative">
          {duration > 0 && moments?.selection?.start != null && (
            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2" aria-hidden="true">
              <div className="absolute h-full rounded-sm bg-warning/80" style={span(moments.selection.start, moments.selection.end ?? moments.selection.start, duration)} />
            </div>
          )}
        <Slider
          value={[shown]}
          min={0}
          max={duration || 1}
          step={0.01}
          disabled={!duration}
          aria-label="Seek"
          onKeyDownCapture={(e) => {
            // The slider would otherwise turn Page Up/Down into large jumps.
            if (navigateTime(e)) e.stopPropagation()
          }}
          onValueChange={(v) => {
            const t = Array.isArray(v) ? v[0] : v
            setScrub(t)
            if (videoRef.current) videoRef.current.currentTime = t
          }}
          onValueCommitted={() => setScrub(null)}
          className="[&_[data-slot=slider-thumb]]:size-3"
        />
        </div>
        {duration > 0 && shownLanes?.length > 0 && <Lanes lanes={shownLanes} duration={duration} onSeek={(ms) => { if (videoRef.current) { rangeRef.current = null; videoRef.current.currentTime = ms / 1000 } }} />}

        <div className="flex flex-wrap items-center gap-0.5 text-white">
          <Tip label="Previous frame" keys=", / PgUp">
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" onClick={() => stepFrame(-1)} aria-label="Previous frame"><RiSkipBackMiniFill /></Button>
          </Tip>
          <Tip label={playing ? 'Pause' : 'Play'} keys="Space">
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>
              {playing ? <RiPauseFill /> : <RiPlayFill />}
            </Button>
          </Tip>
          <Tip label="Next frame" keys=". / PgDn">
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" onClick={() => stepFrame(1)} aria-label="Next frame"><RiSkipForwardMiniFill /></Button>
          </Tip>
          <span className="ml-1.5 font-mono text-xs tabular-nums text-white/70" aria-label="Playback position">
            {formatTime(shown)} / {formatTime(duration)}
            {!playing && duration > 0 && <span className="ml-2">Frame {frameAt(shown, duration, fps) + 1}</span>}
          </span>

          {moments && (
            <div className="ml-2 flex items-center gap-0.5" role="group" aria-label="Moment selection">
              <Tip label="Mark in" keys="I">
                <Button variant="ghost" size="sm" className="text-white hover:bg-white/15 hover:text-white" onClick={markIn} aria-label="Mark in">In</Button>
              </Tip>
              <Tip label="Mark out" keys="O">
                <Button variant="ghost" size="sm" className="text-white hover:bg-white/15 hover:text-white" onClick={markOut} aria-label="Mark out">Out</Button>
              </Tip>
              {moments.selection?.start != null && (
                <span className="font-mono text-[0.6875rem] tabular-nums text-warning" aria-label="Selection">
                  {formatMs(moments.selection.start)}{moments.selection.end != null ? ` – ${formatMs(moments.selection.end)}` : ' – …'}
                </span>
              )}
              <Tip label="Play selection" keys="P">
                <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" disabled={moments.selection?.end == null} onClick={playSelection} aria-label="Play selection"><RiPlayCircleLine /></Button>
              </Tip>
              <Tip label="Loop selection">
                <Toggle pressed={loopSel} onPressedChange={setLoopSel} aria-label="Loop selection" size="sm" className="text-white/80 hover:bg-white/15 hover:text-white aria-pressed:bg-white/20 aria-pressed:text-white">
                  <RiRepeatOneLine />
                </Toggle>
              </Tip>
              <Tip label="Save as moment">
                <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" disabled={moments.selection?.start == null || moments.selection?.end == null} onClick={() => moments.onSave()} aria-label="Save moment"><RiBookmarkLine /></Button>
              </Tip>
            </div>
          )}

          <div className="flex-1" />

          <Tip label="Loop" keys="L">
            <Toggle pressed={loop} onPressedChange={setLoop} aria-label="Loop" size="sm" className="text-white/80 hover:bg-white/15 hover:text-white aria-pressed:bg-white/20 aria-pressed:text-white">
              <RiRepeatLine />
            </Toggle>
          </Tip>

          {lanes?.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" title="Show or hide the rows under the seek bar" className="text-white hover:bg-white/15 hover:text-white aria-expanded:bg-white/15 aria-expanded:text-white" aria-label="Layers" />}>
                <RiStackLine /> <span className="@max-3xl:hidden">Layers</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top">
                {lanes.map(({ label }) => (
                  <DropdownMenuCheckboxItem
                    key={label}
                    checked={!hiddenRows.includes(label)}
                    onCheckedChange={(on) => {
                      const next = on ? hiddenRows.filter((l) => l !== label) : [...hiddenRows, label]
                      setHiddenRows(next); writeStorage(HIDDEN_ROWS_KEY, next.join(','))
                    }}
                  >
                    {label}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" className="min-w-12 text-white hover:bg-white/15 hover:text-white aria-expanded:bg-white/15 aria-expanded:text-white" aria-label={`Playback speed ${rate}x`} />}>
              <RiSpeedLine data-icon="inline-start" /> {rate}x
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuRadioGroup value={String(rate)} onValueChange={(v) => changeRate(Number(v))}>
                {RATES.map((r) => <DropdownMenuRadioItem key={r} value={String(r)}>{r}x</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          <Tip label={muted ? 'Unmute' : 'Mute'} keys="M">
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'}><VolIcon /></Button>
          </Tip>
          <Slider
            value={[muted ? 0 : volume]}
            min={0}
            max={1}
            step={0.05}
            aria-label="Volume"
            className="mx-1 shrink-0 data-horizontal:w-20 @max-lg:hidden"
            onValueChange={(v) => {
              const val = Array.isArray(v) ? v[0] : v
              const nowMuted = val === 0
              setVolume(val); setMuted(nowMuted)
              if (videoRef.current) { videoRef.current.volume = val; videoRef.current.muted = nowMuted }
              writeStorage(VOLUME_KEY, String(val)); writeStorage(MUTED_KEY, nowMuted ? '1' : '0')
            }}
          />
          <Tip label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} keys="F">
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/15 hover:text-white" onClick={toggleFullscreen} aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}>
              {fullscreen ? <RiFullscreenExitLine /> : <RiFullscreenLine />}
            </Button>
          </Tip>
        </div>
      </div>
    </div>
  )
}
