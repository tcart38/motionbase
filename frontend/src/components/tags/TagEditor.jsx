import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { RiAddLine, RiCheckLine, RiCloseLine, RiSparklingLine, RiLockLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.jsx'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command.jsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { cn } from '@/lib/utils.js'
import { patchFile, createTag, createCategory } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'
import { useTaxonomy } from '@/hooks/useTaxonomy.js'

// Once a category has more tags than this, only the most-used ones show inline and the rest
// live behind a searchable "+N more" popover.
const COLLAPSE_AFTER = 10
const VISIBLE_COUNT = 8

function TagToggle({ tag, active, aiSourced, disabled, onToggle, hotkey }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={() => onToggle(tag.id)}
      className={cn(
        'inline-flex min-h-6 max-w-full items-center gap-1 rounded-full border px-2.5 py-1 [overflow-wrap:anywhere] text-xs outline-none transition-colors',
        'focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60',
        active
          ? 'border-primary bg-primary text-primary-foreground hover:bg-primary/90'
          : 'border-input bg-transparent hover:bg-muted'
      )}
    >
      {aiSourced && active && <RiSparklingLine className="size-3" aria-label="Added by AI" />}
      {tag.name}
      {hotkey && <kbd className="ml-0.5 font-mono text-[0.6875rem]">{hotkey}</kbd>}
    </button>
  )
}

function MoreTags({ cat, tags, selectedIds, onToggle }) {
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" size="sm" className="rounded-full text-muted-foreground" />}>
        +{tags.length} more
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-0">
        <Command>
          <CommandInput placeholder={`Search ${cat.name.toLowerCase()}…`} />
          <CommandList className="max-h-60">
            <CommandEmpty>No matching tags.</CommandEmpty>
            {tags.map((t) => (
              <CommandItem key={t.id} value={t.name} data-checked={selectedIds.has(t.id)} onSelect={() => onToggle(t.id)}>
                {t.name}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function InlineAdd({ placeholder, onSubmit, label }) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    const v = value.trim()
    if (!v) return
    setBusy(true)
    try { await onSubmit(v); setValue(''); setOpen(false) } catch (err) { toast.error(err.message) } finally { setBusy(false) }
  }
  if (!open) {
    return (
      <Button variant="ghost" size="sm" className="rounded-full text-muted-foreground" onClick={() => setOpen(true)}>
        <RiAddLine data-icon="inline-start" /> {label}
      </Button>
    )
  }
  return (
    <span className="inline-flex items-center gap-1">
      <Input
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') submit()
          if (e.key === 'Escape') { setOpen(false); setValue('') }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-6 w-32"
        disabled={busy}
      />
      <Button size="icon-sm" variant="ghost" onClick={submit} disabled={busy} aria-label="Save"><RiCheckLine /></Button>
      <Button size="icon-sm" variant="ghost" onClick={() => { setOpen(false); setValue('') }} aria-label="Cancel"><RiCloseLine /></Button>
    </span>
  )
}

function NewTagForm({ choices, category, initialName, selectedIds, onCreate, onNewCategory, onToggle, onCancel, onDone }) {
  const [name, setName] = useState(initialName)
  const [categoryId, setCategoryId] = useState(category ? String(category.id) : choices.length ? '' : 'new')
  const [categoryName, setCategoryName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cat = choices.find((c) => String(c.id) === categoryId)
  const existing = cat?.tags.find((t) => t.name.toLowerCase() === name.trim().toLowerCase())
  const applied = existing && selectedIds.has(existing.id)
  const ready = name.trim() && (cat || (categoryId === 'new' && categoryName.trim()))

  const submit = async (event) => {
    event.preventDefault()
    if (!ready || busy || applied) return
    setBusy(true)
    try {
      if (existing) {
        onToggle(existing.id)
      } else {
        const target = cat ?? await onNewCategory(categoryName.trim())
        if (!cat) setCategoryId(String(target.id))
        await onCreate(target, name.trim())
      }
      onDone()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="space-y-3 p-3" onSubmit={submit} onChange={() => setError('')}>
      <h3 className="text-sm font-semibold">New tag</h3>
      <label className="grid gap-1.5 font-medium">
        Tag name
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
      </label>
      <label className="grid gap-1.5 font-medium">
        Category
        <select className="h-8 w-full min-w-0 rounded-md border border-input bg-popover px-2 focus-visible:ring-2 focus-visible:ring-ring"
          value={categoryId} onChange={(e) => setCategoryId(e.target.value)} disabled={busy}>
          <option value="" disabled>Choose a category</option>
          {choices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          <option value="new">+ New category…</option>
        </select>
      </label>
      {categoryId === 'new' && (
        <label className="grid gap-1.5 font-medium">
          Category name
          <Input autoFocus value={categoryName} onChange={(e) => setCategoryName(e.target.value)} disabled={busy} />
        </label>
      )}
      {existing && <p role="status">{applied ? 'Already applied to this video.' : 'This tag already exists in this category.'}</p>}
      {!applied && cat?.selection === 'single' && cat.tags.some((t) => selectedIds.has(t.id)) && (
        <p>This will replace the current tag in {cat.name}.</p>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Back</Button>
        <Button type="submit" disabled={busy || !ready || applied}>
          {busy ? 'Saving…' : existing ? 'Apply tag' : 'Create and apply'}
        </Button>
      </div>
    </form>
  )
}

function TagPicker({ groups, category, selectedIds, onToggle, onCreate, onNewCategory }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const editable = groups.filter((g) => !g.is_system)
  const choices = category ? [category] : editable
  const changeOpen = (next) => {
    setOpen(next)
    setQuery('')
    setCreating(false)
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        aria-label={category ? `Add tag to ${category.name}` : 'Add tag'}
        render={category
          ? <Button variant="ghost" size="icon-sm" />
          : <Button variant="outline" className="w-full border-dashed" />}
      >
        <RiAddLine />{!category && 'Add tag'}
      </PopoverTrigger>
      <PopoverContent align={category ? 'end' : 'start'} className="max-h-[var(--available-height)] gap-0 overflow-y-auto p-0">
        {creating ? (
          <NewTagForm choices={editable} category={category} initialName={query.trim()} selectedIds={selectedIds}
            onCreate={onCreate} onNewCategory={onNewCategory} onToggle={onToggle}
            onCancel={() => setCreating(false)} onDone={() => changeOpen(false)} />
        ) : (
          <>
            <Command className="h-auto shrink-0" label="Add tag">
              <CommandInput autoFocus value={query} onValueChange={setQuery}
                placeholder={category ? `Search ${category.name}…` : 'Search all tags…'} />
              <CommandList className="max-h-52">
                <CommandEmpty>{query.trim() ? 'No matching tags to add.' : 'No more tags to add.'}</CommandEmpty>
                {choices.filter((cat) => cat.tags.some((t) => !selectedIds.has(t.id))).map((cat) => (
                  <CommandGroup key={cat.id} heading={cat.name + (cat.selection === 'single' ? ' · Pick one' : '')}>
                    {cat.tags.filter((t) => !selectedIds.has(t.id)).map((t) => (
                      <CommandItem key={t.id} value={String(t.id)} keywords={[cat.name, t.name]}
                        onSelect={() => { onToggle(t.id); changeOpen(false) }}>
                        <span className="[overflow-wrap:anywhere]">{t.name}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ))}
              </CommandList>
            </Command>
            <div className="border-t p-1">
              <Button variant="ghost" className="h-8 w-full justify-start font-medium text-foreground" onClick={() => setCreating(true)}>
                <RiAddLine /><span className="truncate">{query.trim() ? `Create “${query.trim()}”` : 'Create new tag'}</span>
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

function AppliedTags({ uploader, groups, selectedIds, aiIds, ...actions }) {
  const { enabled: loginOn } = useAuth()
  const picker = { groups, selectedIds, ...actions }
  return (
    <div className="flex flex-col gap-4">
      {groups.map((cat) => {
        const applied = cat.tags.filter((t) => selectedIds.has(t.id))
        if (!applied.length) return null
        return (
          <section key={cat.id} aria-label={cat.name}>
            <div className="mb-1 flex min-h-6 items-center justify-between text-muted-foreground">
              <h2 className="text-xs font-medium">{cat.name}</h2>
              {cat.is_system
                ? <RiLockLine className="mx-1.5 size-3" aria-label="Set automatically" />
                : <TagPicker {...picker} category={cat} />}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {applied.map((t) => (
                <span key={t.id} className={cn(
                  'inline-flex min-h-6 max-w-full items-center gap-1 rounded-full border pl-2.5 text-xs',
                  cat.is_system ? 'bg-muted pr-2.5' : 'border-primary/20 bg-primary/10 text-primary'
                )}>
                  {aiIds.has(t.id) && <RiSparklingLine className="size-3 shrink-0" aria-label="Added by AI" />}
                  <span className="[overflow-wrap:anywhere]">{t.name}</span>
                  {!cat.is_system && (
                    <Button size="icon-sm" variant="ghost" className="rounded-full hover:bg-primary/15"
                      aria-label={`Remove ${t.name} from ${cat.name}`} onClick={() => actions.onToggle(t.id)}>
                      <RiCloseLine />
                    </Button>
                  )}
                </span>
              ))}
            </div>
          </section>
        )
      })}
      {loginOn && uploader && (
        <section aria-label="Uploaded by">
          <div className="mb-1 flex min-h-6 items-center justify-between text-muted-foreground">
            <h2 className="text-xs font-medium">Uploaded by</h2>
            <RiLockLine className="mx-1.5 size-3" aria-label="Set automatically" />
          </div>
          <Link to={`/library?uploader=${uploader.id}`} title={`Show every video from ${uploader.display_name}`}
            className="inline-flex min-h-6 max-w-full items-center rounded-full border bg-muted px-2.5 text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
            <span className="[overflow-wrap:anywhere]">{uploader.display_name}</span>
          </Link>
        </section>
      )}
      <TagPicker {...picker} />
    </div>
  )
}

/**
 * Tag editor for one file. Changes autosave 600 ms after the last toggle.
 * Categories with selection "single" allow at most one pressed tag; system categories are read-only.
 * `toggleRef` receives the toggle function so a parent can bind keyboard shortcuts.
 * `flushRef` receives a function that saves a pending change at once and resolves when it is stored.
 * `hotkeys` (Map tagId -> key label) shows a key hint on a tag; the caller binds the keys (review triage).
 */
export default function TagEditor({ file, onSaved, onSaveStateChange, showNewCategory = true, appliedOnly = false, hotkeys, toggleRef, flushRef }) {
  const { groups, isLoading } = useTaxonomy()
  const qc = useQueryClient()
  const [selectedIds, setSelectedIds] = useState(() => new Set((file?.tags ?? []).map((t) => t.id)))
  const [saveState, setSaveState] = useState('idle')

  const timer = useRef(null)
  const fileIdRef = useRef(file?.id)
  const pendingRef = useRef(null)
  const onSavedRef = useRef(onSaved)
  useEffect(() => { onSavedRef.current = onSaved }, [onSaved])
  const stateCb = useRef(onSaveStateChange)
  useEffect(() => { stateCb.current = onSaveStateChange }, [onSaveStateChange])
  useEffect(() => { stateCb.current?.(saveState) }, [saveState])

  const saving = useRef(null)
  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const pending = pendingRef.current
    if (!pending) return saving.current
    pendingRef.current = null
    saving.current = save(pending)
    return saving.current
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const save = async (pending) => {
    try {
      const updated = await patchFile(pending.fileId, { tag_ids: [...pending.ids] })
      onSavedRef.current?.(updated)
      qc.invalidateQueries({ queryKey: ['files'] })
      qc.invalidateQueries({ queryKey: ['tags'] })
      setSaveState('saved')
      setTimeout(() => setSaveState((s) => (s === 'saved' ? 'idle' : s)), 1500)
    } catch (err) {
      toast.error(`Could not save tags: ${err.message}`)
      setSaveState('idle')
    }
  }

  // New file: flush anything pending for the previous one, then adopt the new file's tags.
  useEffect(() => {
    if (fileIdRef.current !== file?.id) {
      flush()
      fileIdRef.current = file?.id
    }
    setSelectedIds(new Set((file?.tags ?? []).map((t) => t.id)))
    setSaveState('idle')
  }, [file?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Reflect tags changed from outside (agent, bulk edit) when nothing is pending.
  const tagSig = (file?.tags ?? []).map((t) => t.id).sort().join(',')
  useEffect(() => {
    if (!pendingRef.current) setSelectedIds(new Set((file?.tags ?? []).map((t) => t.id)))
  }, [tagSig]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => { flush() }, [flush])

  const schedule = useCallback((ids) => {
    pendingRef.current = { fileId: file.id, ids }
    setSaveState('saving')
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 600)
  }, [file?.id, flush])

  const toggle = useCallback((tagId) => {
    const cat = groups.find((g) => g.tags.some((t) => t.id === tagId))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(tagId)) next.delete(tagId)
      else {
        if (cat?.selection === 'single') cat.tags.forEach((t) => next.delete(t.id))
        next.add(tagId)
      }
      schedule(next)
      return next
    })
  }, [groups, schedule])

  useEffect(() => {
    if (toggleRef) toggleRef.current = toggle
    return () => { if (toggleRef) toggleRef.current = null }
  }, [toggleRef, toggle])

  useEffect(() => {
    if (flushRef) flushRef.current = flush
    return () => { if (flushRef) flushRef.current = null }
  }, [flushRef, flush])

  const addTag = async (cat, name) => {
    const tag = await createTag({ category_id: cat.id, name })
    qc.invalidateQueries({ queryKey: ['tags'] })
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (cat.selection === 'single') cat.tags.forEach((t) => next.delete(t.id))
      next.add(tag.id)
      schedule(next)
      return next
    })
  }

  const addCategory = async (name) => {
    const category = await createCategory({ name })
    qc.invalidateQueries({ queryKey: ['categories'] })
    return { ...category, tags: [] }
  }

  if (!file) return null
  if (isLoading) return <div className="space-y-4"><Skeleton className="h-16" /><Skeleton className="h-16" /></div>

  const aiIds = new Set((file.tags ?? []).filter((t) => t.source === 'agent').map((t) => t.id))

  if (appliedOnly) {
    return <AppliedTags key={file.id} uploader={file.uploader} groups={groups} selectedIds={selectedIds} aiIds={aiIds}
      onToggle={toggle} onCreate={addTag} onNewCategory={addCategory} />
  }

  return (
    <div className="flex flex-col gap-5">
      {groups.map((cat) => {
        const readOnly = !!cat.is_system
        const single = cat.selection === 'single'
        const collapse = cat.tags.length > COLLAPSE_AFTER
        const byUse = [...cat.tags].sort((a, b) => (b.file_count || 0) - (a.file_count || 0))
        const inline = collapse
          ? [...cat.tags.filter((t) => selectedIds.has(t.id)), ...byUse.filter((t) => !selectedIds.has(t.id))]
              .slice(0, Math.max(VISIBLE_COUNT, cat.tags.filter((t) => selectedIds.has(t.id)).length))
          : cat.tags
        const hidden = collapse ? cat.tags.filter((t) => !inline.includes(t)) : []
        return (
          <section key={cat.id} aria-labelledby={`cat-${cat.id}`}>
            <div className="mb-1.5 flex items-center gap-1.5">
              <h3 id={`cat-${cat.id}`} className="text-xs font-medium text-muted-foreground">{cat.name}</h3>
              {readOnly && (
                <Tooltip>
                  <TooltipTrigger render={<span className="text-muted-foreground" />}><RiLockLine className="size-3" aria-label="Automatic, read-only" /></TooltipTrigger>
                  <TooltipContent>Set automatically</TooltipContent>
                </Tooltip>
              )}
              {single && <Badge variant="ghost" className="h-4 text-[0.6875rem] text-muted-foreground">pick one</Badge>}
            </div>
            {cat.description && <p className="mb-1.5 text-xs text-muted-foreground">{cat.description}</p>}
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex max-w-full flex-wrap items-center gap-1.5 empty:hidden" role="group" aria-description={single ? "Pick one" : undefined} aria-labelledby={`cat-${cat.id}`}>
                {inline.map((t) => (
                  <TagToggle
                    key={t.id}
                    tag={t}
                    active={selectedIds.has(t.id)}
                    aiSourced={aiIds.has(t.id)}
                    disabled={readOnly}
                    onToggle={toggle}
                    hotkey={hotkeys?.get(t.id)}
                  />
                ))}
              </div>
              {hidden.length > 0 && <MoreTags cat={cat} tags={hidden} selectedIds={selectedIds} onToggle={toggle} />}
              {!readOnly && <InlineAdd label="New tag" placeholder="Tag name" onSubmit={(n) => addTag(cat, n)} />}
              {cat.tags.length === 0 && readOnly && <span className="text-xs text-muted-foreground">None</span>}
            </div>
          </section>
        )
      })}
      {showNewCategory && <div><InlineAdd label="New category" placeholder="Category name" onSubmit={addCategory} /></div>}
    </div>
  )
}
