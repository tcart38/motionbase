import React, { useState } from 'react'
import {
  RiArrowDownSLine, RiCheckLine, RiUserLine, RiStarLine, RiStarFill, RiPriceTag3Line, RiSparklingLine, RiCloseLine, RiTimeLine,
} from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Badge } from '@/components/ui/badge.jsx'
import { Checkbox } from '@/components/ui/checkbox.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.jsx'
import { ScrollArea } from '@/components/ui/scroll-area.jsx'
import { Slider } from '@/components/ui/slider.jsx'
import { Toggle } from '@/components/ui/toggle.jsx'

/** "Uploaded by" filter: one person, or files whose uploader is unknown. */
function UploaderFilter({ value, options, onChange }) {
  const items = [
    { value: '', label: 'Anyone' },
    ...options.map((u) => ({ value: String(u.id), label: u.display_name || u.username })),
    { value: 'none', label: 'Unknown' },
  ]
  return (
    <Popover>
      <PopoverTrigger
        render={<Button variant={value ? 'secondary' : 'outline'} size="lg" aria-label={`Filter by uploader${value ? ', one selected' : ''}`} />}
      >
        <RiUserLine data-icon="inline-start" />
        Uploaded by
        {value && <Badge className="h-4 min-w-4 px-1">1</Badge>}
        <RiArrowDownSLine data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 gap-1">
        <ScrollArea className="max-h-64">
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5 pr-3" role="listbox" aria-label="Uploaded by">
            {items.map((it) => (
              <li key={it.value} role="option" aria-selected={value === it.value}>
                <button
                  type="button"
                  onClick={() => onChange(it.value)}
                  className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-muted"
                >
                  <RiCheckLine className={`size-3.5 ${value === it.value ? '' : 'invisible'}`} />
                  <span className="min-w-0 flex-1 truncate" title={it.label}>{it.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </ScrollArea>
        <p className="px-1.5 pt-1 text-[0.6875rem] text-muted-foreground">Unknown: added before accounts, by the library scan, or with login off.</p>
      </PopoverContent>
    </Popover>
  )
}

const STEPS = 1000
// Slider position (0..STEPS) <-> seconds. Squared so short clips get most of the travel.
const posToSecs = (pos, max) => Math.round(max * (pos / STEPS) ** 2)
const secsToPos = (secs, max) => Math.round(Math.sqrt(Math.min(Math.max(secs, 0) / max, 1)) * STEPS)

export function formatSecs(s) {
  s = Math.round(s)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

/** Duration range filter: a two-handle slider over the library's stored durations (seconds). */
function DurationFilter({ min, max, bounds, onChange }) {
  const top = Math.max(1, Math.ceil(bounds?.max ?? 0))
  const lo = min === '' ? 0 : Number(min)
  const hi = max === '' ? top : Number(max)
  const [drag, setDrag] = useState(null)
  const pos = drag ?? [secsToPos(lo, top), secsToPos(hi, top)]
  const active = min !== '' || max !== ''
  const curLo = drag ? posToSecs(drag[0], top) : lo
  const curHi = drag ? posToSecs(drag[1], top) : hi
  const commit = ([a, b]) => {
    setDrag(null)
    onChange(a <= 0 ? '' : String(posToSecs(a, top)), b >= STEPS ? '' : String(posToSecs(b, top)))
  }
  return (
    <Popover>
      <PopoverTrigger render={<Button variant={active ? 'secondary' : 'outline'} size="lg" aria-label={`Filter by duration${active ? `, ${durationLabel(min, max)}` : ''}`} />}>
        <RiTimeLine data-icon="inline-start" />
        Duration
        {active && <span className="text-xs tabular-nums">{durationLabel(min, max)}</span>}
        <RiArrowDownSLine data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-3">
        {bounds?.max ? (
          <>
            <div className="flex justify-between text-xs tabular-nums">
              <span>{formatSecs(curLo)}</span>
              <span>{curHi >= top ? `${formatSecs(top)}+` : formatSecs(curHi)}</span>
            </div>
            <Slider
              min={0} max={STEPS} step={1} value={pos} minStepsBetweenValues={1}
              onValueChange={setDrag} onValueCommitted={commit}
              aria-label="Duration range"
            />
            {active && <Button variant="ghost" size="sm" onClick={() => { setDrag(null); onChange('', '') }}>Any length</Button>}
          </>
        ) : <p className="text-xs text-muted-foreground">No videos with a known duration yet.</p>}
      </PopoverContent>
    </Popover>
  )
}

export function durationLabel(min, max) {
  if (min !== '' && max !== '') return `${formatSecs(Number(min))} – ${formatSecs(Number(max))}`
  if (min !== '') return `≥ ${formatSecs(Number(min))}`
  if (max !== '') return `≤ ${formatSecs(Number(max))}`
  return ''
}

function CategoryFilter({ cat, selected, onToggle }) {
  const [query, setQuery] = useState('')
  const count = cat.tags.filter((t) => selected.has(t.id)).length
  const shown = cat.tags.filter((t) => t.name.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <Popover onOpenChange={(o) => { if (!o) setQuery('') }}>
      <PopoverTrigger
        render={<Button variant={count ? 'secondary' : 'outline'} size="lg" aria-label={`Filter by ${cat.name}${count ? `, ${count} selected` : ''}`} />}
      >
        {cat.name}
        {count > 0 && <Badge className="h-4 min-w-4 px-1">{count}</Badge>}
        <RiArrowDownSLine data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 gap-2">
        {cat.tags.length > 8 && (
          <Input placeholder={`Search ${cat.name.toLowerCase()}…`} value={query} onChange={(e) => setQuery(e.target.value)} aria-label={`Search ${cat.name} tags`} />
        )}
        <ScrollArea className="max-h-64">
          <ul className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5 pr-3">
            {shown.map((t) => (
              <li key={t.id}>
                <label className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-muted">
                  <Checkbox className="shrink-0" checked={selected.has(t.id)} onCheckedChange={() => onToggle(t.id)} />
                  <span className="min-w-0 flex-1 truncate" title={t.name}>{t.name}</span>
                  <span className="shrink-0 pl-1 tabular-nums text-muted-foreground">{t.file_count}</span>
                </label>
              </li>
            ))}
            {shown.length === 0 && <li className="px-1.5 py-2 text-muted-foreground">No matching tags</li>}
          </ul>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

/**
 * Filter controls and the row of active-filter chips.
 * `filters`: { tags:Set, favorites, untagged, ai }; `groups`: categories with tags.
 */
export default function FilterBar({ groups, tags, filters, onToggleTag, onToggleFlag, onClear, uploaderOptions, onSetUploader, durationBounds, onSetDuration }) {
  const { tags: selected, favorites, untagged, ai, uploader = '', durationMin = '', durationMax = '' } = filters
  const showUploader = !!onSetUploader
  const uploaderName = uploader === 'none' ? 'Unknown' : (uploaderOptions ?? []).find((u) => String(u.id) === uploader)?.display_name ?? `User ${uploader}`
  const tagById = new Map(tags.map((t) => [t.id, t]))
  const active = selected.size > 0 || favorites || untagged || ai || !!uploader || durationMin !== '' || durationMax !== ''
  const visibleGroups = groups.filter((g) => g.tags.length > 0)

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filters">
        {visibleGroups.map((cat) => (
          <CategoryFilter key={cat.id} cat={cat} selected={selected} onToggle={onToggleTag} />
        ))}
        {onSetDuration && <DurationFilter min={durationMin} max={durationMax} bounds={durationBounds} onChange={onSetDuration} />}
        {showUploader && <UploaderFilter value={uploader} options={uploaderOptions ?? []} onChange={onSetUploader} />}
        <Toggle variant="outline" size="lg" pressed={favorites} onPressedChange={() => onToggleFlag('favorites')} aria-label="Favorites only">
          {favorites ? <RiStarFill className="text-warning" /> : <RiStarLine />} Favorites
        </Toggle>
        <Toggle variant="outline" size="lg" pressed={untagged} onPressedChange={() => onToggleFlag('untagged')} aria-label="Only files with no tags (aspect ratio does not count)">
          <RiPriceTag3Line /> No tags
        </Toggle>
        <Toggle variant="outline" size="lg" pressed={ai} onPressedChange={() => onToggleFlag('ai')} aria-label="Only files tagged by an AI agent">
          <RiSparklingLine /> AI-tagged
        </Toggle>
      </div>

      {active && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label="Active filters">
          {[...selected].map((id) => {
            const t = tagById.get(id)
            return t ? <Chip key={id} onRemove={() => onToggleTag(id)}>{t.category_name}: {t.name}</Chip> : null
          })}
          {favorites && <Chip onRemove={() => onToggleFlag('favorites')}>Favorites</Chip>}
          {untagged && <Chip onRemove={() => onToggleFlag('untagged')}>No tags</Chip>}
          {ai && <Chip onRemove={() => onToggleFlag('ai')}>AI-tagged</Chip>}
          {(durationMin !== '' || durationMax !== '') && <Chip onRemove={() => onSetDuration('', '')}>Duration: {durationLabel(durationMin, durationMax)}</Chip>}
          {uploader && <Chip onRemove={() => onSetUploader('')}>Uploaded by: {uploaderName}</Chip>}
          <Button variant="ghost" size="sm" onClick={onClear}>Clear all</Button>
        </div>
      )}
    </div>
  )
}

function Chip({ children, onRemove }) {
  return (
    <Badge variant="secondary" className="h-6 max-w-full gap-1 pr-1 text-xs">
      <span className="truncate">{children}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove filter ${React.Children.toArray(children).join('')}`}
        className="rounded-full p-0.5 hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <RiCloseLine className="size-3" />
      </button>
    </Badge>
  )
}
