import React, { useState } from 'react'
import {
  RiArrowDownSLine, RiCheckLine, RiUserLine, RiStarLine, RiStarFill, RiPriceTag3Line, RiSparklingLine, RiCloseLine, RiTimeLine, RiFilter3Line,
} from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Badge } from '@/components/ui/badge.jsx'
import { Checkbox } from '@/components/ui/checkbox.jsx'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.jsx'
import { ScrollArea } from '@/components/ui/scroll-area.jsx'
import { Slider } from '@/components/ui/slider.jsx'
import { Switch } from '@/components/ui/switch.jsx'
import { Toggle } from '@/components/ui/toggle.jsx'

/** "Uploaded by" choices: one person, or files whose uploader is unknown. */
function UploaderList({ value, options, onChange }) {
  const items = [
    { value: '', label: 'Anyone' },
    ...options.map((u) => ({ value: String(u.id), label: u.display_name || u.username })),
    { value: 'none', label: 'Unknown' },
  ]
  return (
    <>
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
    </>
  )
}

function UploaderFilter({ value, options, onChange, onOpenChange }) {
  return (
    <Popover onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={<Button variant={value ? 'secondary' : 'outline'} size="lg" aria-label={`Filter by uploader${value ? ', one selected' : ''}`} />}
      >
        <RiUserLine data-icon="inline-start" />
        Uploaded by
        {value && <Badge className="h-4 min-w-4 px-1">1</Badge>}
        <RiArrowDownSLine data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 gap-1">
        <UploaderList value={value} options={options} onChange={onChange} />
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

/** Duration range: a two-handle slider over the library's stored durations (seconds). */
function DurationPanel({ min, max, bounds, onChange }) {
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
  if (!bounds?.max) return <p className="text-xs text-muted-foreground">No videos with a known duration yet.</p>
  return (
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
  )
}

function DurationFilter({ min, max, bounds, onChange, onOpenChange }) {
  const active = min !== '' || max !== ''
  return (
    <Popover onOpenChange={onOpenChange}>
      <PopoverTrigger render={<Button variant={active ? 'secondary' : 'outline'} size="lg" aria-label={`Filter by duration${active ? `, ${durationLabel(min, max)}` : ''}`} />}>
        <RiTimeLine data-icon="inline-start" />
        Duration
        {active && <span className="text-xs tabular-nums">{durationLabel(min, max)}</span>}
        <RiArrowDownSLine data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-3">
        <DurationPanel min={min} max={max} bounds={bounds} onChange={onChange} />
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

function TagList({ cat, selected, onToggle }) {
  const [query, setQuery] = useState('')
  const shown = cat.tags.filter((t) => t.name.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <>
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
    </>
  )
}

function CategoryFilter({ cat, selected, onToggle, onOpenChange }) {
  const count = cat.tags.filter((t) => selected.has(t.id)).length

  return (
    <Popover onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={<Button variant={count ? 'secondary' : 'outline'} size="lg" aria-label={`Filter by ${cat.name}${count ? `, ${count} selected` : ''}`} />}
      >
        {cat.name}
        {count > 0 && <Badge className="h-4 min-w-4 px-1">{count}</Badge>}
        <RiArrowDownSLine data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 gap-2">
        <TagList cat={cat} selected={selected} onToggle={onToggle} />
      </PopoverContent>
    </Popover>
  )
}

const PINNED_KEY = 'pinnedFilters'

/** The user's always-shown filters (category ids and built-in keys); null = never chosen. */
function usePinned() {
  const [pinned, setPinned] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(PINNED_KEY))
      return Array.isArray(v) ? v : null
    } catch { return null }
  })
  const save = (next) => {
    setPinned(next)
    try { localStorage.setItem(PINNED_KEY, JSON.stringify(next)) } catch { /* ignore */ }
  }
  return [pinned, save]
}

/**
 * Every filter, to use now (expand a row or tick it) or to keep in the bar ("Always show" switch).
 * Controls expand inline so there are no popovers inside the dialog.
 */
function MoreFilters({ items, pinned, onPin }) {
  const [expanded, setExpanded] = useState(null)
  return (
    <Dialog onOpenChange={(o) => { if (!o) setExpanded(null) }}>
      <DialogTrigger render={<Button variant="ghost" size="lg" />}>
        <RiFilter3Line data-icon="inline-start" />
        More filters
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] grid-rows-[auto_auto_minmax(0,1fr)] gap-2">
        <DialogHeader>
          <DialogTitle>More filters</DialogTitle>
          <DialogDescription>Choose a filter to use it now. Switch on “Always show” to keep it in the filter bar.</DialogDescription>
        </DialogHeader>
        <div className="flex justify-between border-b pb-1 text-[0.6875rem] font-medium text-muted-foreground" aria-hidden>
          <span>Use now</span>
          <span>Always show</span>
        </div>
        <ul className="-mx-1 overflow-y-auto px-1">
          {items.map((it) => {
            const open = expanded === it.key
            return (
              <li key={it.key}>
                <div className="flex items-center gap-3">
                  {it.panel ? (
                    <button
                      type="button"
                      onClick={() => setExpanded(open ? null : it.key)}
                      aria-expanded={open}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RiArrowDownSLine className={`size-3.5 shrink-0 ${open ? '' : '-rotate-90'}`} />
                      <span className="truncate">{it.name}</span>
                      {!!it.count && <Badge className="h-4 min-w-4 px-1">{it.count}</Badge>}
                    </button>
                  ) : (
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-muted">
                      <Checkbox className="shrink-0" checked={it.active} onCheckedChange={it.toggle} />
                      <span className="truncate">{it.name}</span>
                    </label>
                  )}
                  <Switch className="mr-1" checked={pinned.includes(it.key)} onCheckedChange={(on) => onPin(it.key, on)} aria-label={`Always show ${it.name}`} />
                </div>
                {open && <div className="mb-2 ml-3 flex flex-col gap-2 border-l py-1 pl-3">{it.panel}</div>}
              </li>
            )
          })}
        </ul>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Filter controls and the row of active-filter chips.
 * `filters`: { tags:Set, favorites, untagged, ai }; `groups`: categories with tags.
 * The bar holds the pinned filters plus any active one; the rest live under More filters.
 */
export default function FilterBar({ groups, tags, filters, onToggleTag, onToggleFlag, onClear, uploaderOptions, onSetUploader, durationBounds, onSetDuration }) {
  const { tags: selected, favorites, untagged, ai, uploader = '', durationMin = '', durationMax = '' } = filters
  const showUploader = !!onSetUploader
  const uploaderName = uploader === 'none' ? 'Unknown' : (uploaderOptions ?? []).find((u) => String(u.id) === uploader)?.display_name ?? `User ${uploader}`
  const tagById = new Map(tags.map((t) => [t.id, t]))
  const active = selected.size > 0 || favorites || untagged || ai || !!uploader || durationMin !== '' || durationMax !== ''
  const visibleGroups = groups.filter((g) => g.tags.length > 0)
  const hasDuration = durationMin !== '' || durationMax !== ''

  // One entry per filter: `bar` is its control in the filter bar, `panel` (or `toggle`) its row in More filters.
  const flag = (key, name, on, label, icon) => ({
    key, name, active: on, toggle: () => onToggleFlag(key),
    bar: (
      <Toggle key={key} variant="outline" size="lg" pressed={on} onPressedChange={() => onToggleFlag(key)} aria-label={label}>
        {icon} {name}
      </Toggle>
    ),
  })
  // An unpinned filter stays in the bar while its popover is open, so unticking its last tag doesn't close it.
  const [openKey, setOpenKey] = useState(null)
  const holdOpen = (key) => (o) => setOpenKey(o ? key : null)
  const uploaderProps = { value: uploader, options: uploaderOptions ?? [], onChange: onSetUploader }
  const durationProps = { min: durationMin, max: durationMax, bounds: durationBounds, onChange: onSetDuration }
  const items = [
    ...visibleGroups.map((cat) => {
      const count = cat.tags.filter((t) => selected.has(t.id)).length
      return {
        key: cat.id, name: cat.name, count, active: count > 0,
        panel: <TagList cat={cat} selected={selected} onToggle={onToggleTag} />,
        bar: <CategoryFilter key={cat.id} cat={cat} selected={selected} onToggle={onToggleTag} onOpenChange={holdOpen(cat.id)} />,
      }
    }),
    onSetDuration && {
      key: 'duration', name: 'Duration', count: hasDuration ? 1 : 0, active: hasDuration,
      panel: <DurationPanel {...durationProps} />,
      bar: <DurationFilter key="duration" {...durationProps} onOpenChange={holdOpen('duration')} />,
    },
    showUploader && {
      key: 'uploader', name: 'Uploaded by', count: uploader ? 1 : 0, active: !!uploader,
      panel: <UploaderList {...uploaderProps} />,
      bar: <UploaderFilter key="uploader" {...uploaderProps} onOpenChange={holdOpen('uploader')} />,
    },
    flag('favorites', 'Favorites', favorites, 'Favorites only', favorites ? <RiStarFill className="text-warning" /> : <RiStarLine />),
    flag('untagged', 'No tags', untagged, 'Only files with no tags (aspect ratio does not count)', <RiPriceTag3Line />),
    flag('ai', 'AI-tagged', ai, 'Only files tagged by an AI agent', <RiSparklingLine />),
  ].filter(Boolean)

  const [saved, setSaved] = usePinned()
  // Never chosen: a set that fits one desktop row.
  const pinned = saved ?? [...(showUploader ? ['uploader'] : []), ...visibleGroups.slice(0, showUploader ? 3 : 4).map((g) => g.id), 'duration', 'favorites']
  const pin = (key, on) => setSaved(on ? [...pinned, key] : pinned.filter((k) => k !== key))

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filters">
        {items.filter((it) => pinned.includes(it.key) || it.active || openKey === it.key).map((it) => it.bar)}
        <MoreFilters items={items} pinned={pinned} onPin={pin} />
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
