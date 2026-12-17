import React, { useEffect, useRef, useState } from 'react'
import { RiCheckLine, RiCloseLine, RiPencilLine, RiLayoutGridLine, RiStackLine, RiArrowLeftSLine, RiArrowRightSLine } from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { thumbnailUrl } from '@/api/client.js'
import { cn } from '@/lib/utils.js'

export const clipsOf = (g) => (g?.members ?? []).filter((m) => !m.deleted_at)

/** Thumbnail strip to move between the clips of a media group without leaving the Library context. */
export function GroupStrip({ group, currentId, onOpen }) {
  const items = clipsOf(group)
  const idx = items.findIndex((m) => String(m.id) === String(currentId))
  const go = (d) => { if (items.length > 1 && idx !== -1) onOpen(items[(idx + d + items.length) % items.length].id) }
  const stripRef = useRef(null)
  useEffect(() => {
    stripRef.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [currentId, items.length])
  useEffect(() => {
    const onKey = (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable=true], [role=dialog]')) return
      e.preventDefault()
      go(e.key === 'ArrowLeft' ? -1 : 1)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })
  if (items.length < 2 || idx === -1) return null
  return (
    <nav aria-label={`Clips in ${group.title}`} className="shrink-0 rounded-xl bg-card p-2 ring-1 ring-foreground/10" data-testid="group-strip">
      <div className="mb-1.5 flex items-center gap-2 text-xs">
        <RiStackLine className="size-3.5 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium" title={group.title}>{group.title}</span>
        <span className="tabular-nums text-muted-foreground" aria-live="polite">Item {idx + 1} of {items.length}</span>
        <Button variant="outline" size="icon-sm" onClick={() => go(-1)} aria-label="Previous item in group" title="Previous item (Alt+←)"><RiArrowLeftSLine /></Button>
        <Button variant="outline" size="icon-sm" onClick={() => go(1)} aria-label="Next item in group" title="Next item (Alt+→)"><RiArrowRightSLine /></Button>
      </div>
      <ul ref={stripRef} className="flex gap-1.5 overflow-x-auto p-0.5">
        {items.map((m, i) => (
          <li key={m.id} className="shrink-0">
            <button
              type="button"
              onClick={() => onOpen(m.id)}
              aria-label={`Item ${i + 1} of ${items.length}: ${m.filename}`}
              aria-current={i === idx ? 'true' : undefined}
              title={m.filename}
              className={cn(
                'relative block h-12 w-20 overflow-hidden rounded-md bg-muted outline-none ring-1 ring-foreground/10 focus-visible:ring-2 focus-visible:ring-ring',
                i === idx ? 'ring-2 ring-primary' : 'opacity-70 hover:opacity-100'
              )}
            >
              {thumbnailUrl(m) ? <img src={thumbnailUrl(m)} alt="" loading="lazy" draggable={false} className="size-full object-cover" /> : null}
              <span className="absolute bottom-0.5 left-0.5 rounded bg-black/70 px-1 font-mono text-[0.6875rem] text-white">{i + 1}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** Info tab rows for a clip that belongs to a group: inline rename, remove from group, ungroup. */
export function GroupInfo({ file, group, onRename, onRemove, onUngroup }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState(null)
  const title = group?.title ?? file.group_title
  const save = async () => {
    const t = draft.trim()
    if (!t || t === title) { setEditing(false); return }
    try { await onRename(t); setEditing(false); setError(null) } catch (err) { setError(err.message) }
  }
  return (
    <>
      <dt className="text-muted-foreground">Group</dt>
      <dd className="grid gap-1.5">
        {editing ? (
          <span className="flex items-center gap-1">
            <Input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Group name" className="h-7"
              onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false) }} />
            <Button size="icon-sm" variant="ghost" onClick={save} aria-label="Save group name"><RiCheckLine /></Button>
            <Button size="icon-sm" variant="ghost" onClick={() => setEditing(false)} aria-label="Cancel rename"><RiCloseLine /></Button>
          </span>
        ) : (
          <span className="flex items-center gap-1">
            <RiStackLine className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate" title={title} data-testid="group-title">{title}</span>
            <Button size="icon-sm" variant="ghost" onClick={() => { setDraft(title); setEditing(true) }} aria-label="Rename group"><RiPencilLine /></Button>
          </span>
        )}
        {error && <span role="alert" className="text-destructive">{error}</span>}
        <span className="flex flex-wrap gap-1.5">
          <Button size="xs" variant="outline" onClick={onRemove}>Remove from group</Button>
          <Button size="xs" variant="outline" onClick={onUngroup}><RiLayoutGridLine data-icon="inline-start" /> Ungroup</Button>
        </span>
      </dd>
    </>
  )
}
