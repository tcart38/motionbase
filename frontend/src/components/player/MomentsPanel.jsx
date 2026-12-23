import React, { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RiAddLine, RiCheckLine, RiDeleteBinLine, RiEditLine, RiLinkM, RiPlayCircleLine, RiTimeLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Label } from '@/components/ui/label.jsx'
import { Textarea } from '@/components/ui/textarea.jsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.jsx'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command.jsx'
import { getMoments, createMoment, patchMoment, deleteMoment, restoreMoment, momentFrameUrl } from '@/api/client.js'
import SuggestionsPanel from '@/components/player/SuggestionsPanel.jsx'
import { useTaxonomy } from '@/hooks/useTaxonomy.js'
import { checkTimes, formatMs } from '@/lib/moments.js'
import { cn } from '@/lib/utils.js'

export const momentsKey = (fileId) => ['moments', String(fileId)]

export function TagPicker({ value, onChange }) {
  const { groups, tags } = useTaxonomy()
  const usable = groups.filter((g) => !g.is_system && g.tags.length)
  const byId = new Map(tags.map((t) => [t.id, t]))
  const toggle = (id) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id])
  return (
    <div className="flex flex-wrap items-center gap-1">
      {value.map((id) => byId.get(id) && (
        <Badge key={id} variant="secondary" className="cursor-pointer" onClick={() => toggle(id)} title="Remove">{byId.get(id).name} ×</Badge>
      ))}
      <Popover>
        <PopoverTrigger render={<Button type="button" variant="outline" size="xs" aria-label="Add moment tag" />}><RiAddLine data-icon="inline-start" /> Tag</PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-0">
          <Command>
            <CommandInput placeholder="Find a tag…" />
            <CommandList>
              <CommandEmpty>No tags</CommandEmpty>
              {usable.map((g) => (
                <CommandGroup key={g.id} heading={g.name}>
                  {g.tags.map((t) => (
                    <CommandItem key={t.id} value={`${g.name} ${t.name}`} onSelect={() => toggle(t.id)}>
                      {t.name}{value.includes(t.id) && <RiCheckLine className="ml-auto size-3.5" />}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** Create / edit form. `initial` is a moment, or { start_ms, end_ms } for a new one. */
function MomentForm({ initial, durationMs, controllerRef, onCancel, onSubmit, busy }) {
  const [title, setTitle] = useState(initial.title ?? '')
  const [start, setStart] = useState(formatMs(initial.start_ms))
  const [end, setEnd] = useState(formatMs(initial.end_ms))
  const [description, setDescription] = useState(initial.description ?? '')
  const [soundCue, setSoundCue] = useState(initial.sound_cue ?? '')
  const [tagIds, setTagIds] = useState(initial.tags?.map((t) => t.id) ?? [])
  const [error, setError] = useState(null)
  useEffect(() => { setStart(formatMs(initial.start_ms)); setEnd(formatMs(initial.end_ms)) }, [initial.start_ms, initial.end_ms])

  const submit = (e) => {
    e.preventDefault()
    const t = checkTimes(start, end, durationMs)
    if (t.error) return setError(t.error)
    if (!title.trim()) return setError('Give the moment a short title')
    setError(null)
    onSubmit({ start_ms: t.start, end_ms: t.end, title: title.trim(), description: description.trim() || null, sound_cue: soundCue.trim() || null, tag_ids: tagIds })
  }
  const now = () => formatMs(controllerRef?.current?.currentMs?.() ?? 0)
  return (
    <form onSubmit={submit} className="grid gap-2 rounded-lg border bg-muted/30 p-2.5" aria-label={initial.id ? 'Edit moment' : 'New moment'}>
      <div className="grid gap-1">
        <Label htmlFor="moment-title" className="text-xs">Title</Label>
        <Input id="moment-title" autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder="Pill typography" />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="grid gap-1">
          <Label htmlFor="moment-start" className="text-xs">Start</Label>
          <div className="flex gap-1">
            <Input id="moment-start" className="font-mono" value={start} onChange={(e) => setStart(e.target.value)} />
            <Button type="button" variant="outline" size="icon-sm" aria-label="Use current time as start" title="Use current time" onClick={() => setStart(now())}><RiTimeLine /></Button>
          </div>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="moment-end" className="text-xs">End</Label>
          <div className="flex gap-1">
            <Input id="moment-end" className="font-mono" value={end} onChange={(e) => setEnd(e.target.value)} />
            <Button type="button" variant="outline" size="icon-sm" aria-label="Use current time as end" title="Use current time" onClick={() => setEnd(now())}><RiTimeLine /></Button>
          </div>
        </div>
      </div>
      <div className="grid gap-1">
        <Label className="text-xs">Tags for this moment</Label>
        <TagPicker value={tagIds} onChange={setTagIds} />
      </div>
      <div className="grid gap-1">
        <Label htmlFor="moment-desc" className="text-xs">Description (optional)</Label>
        <Textarea id="moment-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="grid gap-1">
        <Label htmlFor="moment-cue" className="text-xs">Sound cue (optional)</Label>
        <Input id="moment-cue" value={soundCue} onChange={(e) => setSoundCue(e.target.value)} placeholder="Soft click on the wipe" />
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy}>{busy ? 'Saving…' : 'Save moment'}</Button>
      </div>
    </form>
  )
}

/**
 * The Moments tab of the Player: a file's moments, with play, edit, delete (Undo in the toast) and copy link.
 * `draft` = { start_ms, end_ms } opens the form for a new moment (from Save moment in the player).
 */
export default function MomentsPanel({ file, controllerRef, draft, onDraftHandled, onPlay, onCopyLink, onSelectionFromMoment }) {
  const qc = useQueryClient()
  const key = momentsKey(file.id)
  const { data, isLoading, isError } = useQuery({ queryKey: key, queryFn: () => getMoments(file.id) })
  const moments = (data?.moments ?? []).filter((m) => m.review_state === 'accepted') // drafts and rejected live in Suggestions
  const [editing, setEditing] = useState(null) // moment | { start_ms, end_ms } | null
  const durationMs = Math.round((file.duration || 0) * 1000)
  useEffect(() => { if (draft) { setEditing({ start_ms: draft.start_ms, end_ms: draft.end_ms, title: draft.title }); onDraftHandled?.() } }, [draft]) // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => qc.invalidateQueries({ queryKey: key })
  const onError = (e) => {
    if (e.body?.code === 'stale_revision') { toast.error('This moment was changed somewhere else. Reloaded the latest.'); refresh(); setEditing(null) } else toast.error(e.message)
  }
  const save = useMutation({
    mutationFn: (body) => (editing?.id ? patchMoment(editing.id, { ...body, revision: editing.revision }) : createMoment(file.id, body)),
    onSuccess: () => { setEditing(null); refresh(); toast.success('Moment saved') },
    onError,
  })
  const remove = useMutation({
    mutationFn: (m) => deleteMoment(m.id, m.revision),
    onSuccess: (r) => {
      refresh()
      toast('Moment deleted', { action: { label: 'Undo', onClick: () => restoreMoment(r.moment.id).then(refresh).catch((e) => toast.error(e.message)) } })
    },
    onError,
  })

  const sorted = useMemo(() => moments.slice().sort((a, b) => a.start_ms - b.start_ms || a.id - b.id), [moments])

  return (
    <div className="grid gap-2 p-3">
      <SuggestionsPanel file={file} onAudition={onPlay} />
      {editing && (
        <MomentForm initial={editing} durationMs={durationMs} controllerRef={controllerRef} busy={save.isPending}
          onCancel={() => setEditing(null)} onSubmit={(b) => save.mutate(b)} />
      )}
      {!editing && (
        <Button variant="outline" size="sm" className="justify-self-start" onClick={() => {
          const cur = controllerRef?.current?.currentMs?.() ?? 0
          setEditing({ start_ms: cur, end_ms: Math.min(durationMs, cur + 1000) })
        }}><RiAddLine data-icon="inline-start" /> New moment at current time</Button>
      )}
      {isLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
      {isError && <p className="text-xs text-destructive">Could not load moments.</p>}
      {!isLoading && !isError && sorted.length === 0 && !editing && (
        <p className="text-xs text-muted-foreground">No moments yet. Press <kbd className="font-mono">I</kbd> and <kbd className="font-mono">O</kbd> in the player to mark a range, then save it.</p>
      )}
      <ul className="grid gap-1.5">
        {sorted.map((m) => (
          <li key={m.id} className={cn('rounded-lg border p-2', m.stale && 'border-warning/60')}>
            <div className="flex items-start gap-2">
              <img src={momentFrameUrl(m, 160)} alt="" loading="lazy" className="h-10 w-16 shrink-0 rounded bg-muted object-cover" onError={(e) => { e.currentTarget.style.display = 'none' }} />
              <button type="button" className="flex min-w-0 flex-1 flex-col items-start text-left" onClick={() => onPlay(m)} aria-label={`Play moment ${m.title}`}>
                <span className="font-mono text-[0.6875rem] tabular-nums text-muted-foreground">{formatMs(m.start_ms)} – {formatMs(m.end_ms)}</span>
                <span className="w-full truncate text-xs font-medium">{m.title}</span>
                {m.catalog_run != null && <span className="text-[0.6875rem] text-muted-foreground">Added by AI</span>}
              </button>
              <div className="flex shrink-0 items-center">
                <Button variant="ghost" size="icon-sm" aria-label="Play moment" onClick={() => onPlay(m)}><RiPlayCircleLine /></Button>
                <Button variant="ghost" size="icon-sm" aria-label="Copy link to moment" title="Copy link" onClick={() => onCopyLink(m)}><RiLinkM /></Button>
                <Button variant="ghost" size="icon-sm" aria-label="Edit moment" onClick={() => { onSelectionFromMoment?.(m); setEditing(m) }}><RiEditLine /></Button>
                <Button variant="ghost" size="icon-sm" aria-label="Delete moment" onClick={() => remove.mutate(m)}><RiDeleteBinLine /></Button>
              </div>
            </div>
            {(m.tags.length > 0 || m.description || m.sound_cue || m.stale) && (
              <div className="mt-1 grid gap-1">
                {m.tags.length > 0 && <div className="flex flex-wrap gap-1">{m.tags.map((t) => <Badge key={t.id} variant="secondary">{t.name}</Badge>)}</div>}
                {m.description && <p className="text-xs text-muted-foreground">{m.description}</p>}
                {m.sound_cue && <p className="text-xs text-muted-foreground">Sound: {m.sound_cue}</p>}
                {m.stale && <p className="text-xs text-warning">The file changed after this was marked. Check that the range still fits.</p>}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
