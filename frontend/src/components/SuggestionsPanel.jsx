import React, { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RiArrowGoBackLine, RiCheckLine, RiCloseLine, RiPlayCircleLine, RiSparklingLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { getProposals, decideProposals, revertActivity } from '@/api/client.js'
import { checkTimes, formatMs } from '@/lib/moments.js'
import { cn } from '@/lib/utils.js'

export const proposalsKey = (fileId) => ['proposals', String(fileId)]

const pct = (c) => (c == null ? null : `${Math.round(c * 100)}%`)

/** One suggested moment: audition, edit bounds, pick tags, accept or reject. Nothing changes until a person accepts. */
function SuggestionRow({ s, durationMs, picked, onPick, tagPicked, onTagPick, onAudition, edit, onEdit, error }) {
  const m = s.moment
  const unavailable = s.stale && s.run?.catalog_run != null
  const rejected = s.decision === 'rejected'
  return (
    <li className={cn('rounded-lg border p-2', rejected && 'opacity-70', s.stale && 'border-amber-500/60')}>
      <div className="flex items-start gap-2">
        {!rejected && <input type="checkbox" className="mt-1 size-4" checked={!unavailable && picked} disabled={unavailable} onChange={onPick} aria-label={`Select suggestion ${m.title}`} />}
        <div className="min-w-0 flex-1">
          {s.run?.catalog_run != null && <p className="text-[0.6875rem] font-medium">Catalog run #{s.run.catalog_run}</p>}
          {edit ? (
            <div className="grid gap-1">
              <Input value={edit.title} aria-label="Suggestion title" maxLength={200} onChange={(e) => onEdit({ ...edit, title: e.target.value })} />
              <div className="flex gap-1">
                <Input className="font-mono" value={edit.start} aria-label="Suggestion start" onChange={(e) => onEdit({ ...edit, start: e.target.value })} />
                <Input className="font-mono" value={edit.end} aria-label="Suggestion end" onChange={(e) => onEdit({ ...edit, end: e.target.value })} />
              </div>
            </div>
          ) : (
            <>
              <span className="font-mono text-[0.6875rem] tabular-nums text-muted-foreground">{formatMs(m.start_ms)} – {formatMs(m.end_ms)}</span>
              <p className="truncate text-xs font-medium">{m.title}</p>
            </>
          )}
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {s.confidence != null && <Badge variant="outline" title="The agent's confidence">{pct(s.confidence)}</Badge>}
          <Button variant="ghost" size="icon-sm" aria-label={`Audition ${m.title}`} title="Audition" onClick={() => onAudition(edit ? checkTimesToMs(edit, durationMs) ?? m : m)}><RiPlayCircleLine /></Button>
        </div>
      </div>
      {(m.description || m.sound_cue || s.evidence) && (
        <div className="mt-1 grid gap-0.5 text-xs text-muted-foreground">
          {m.description && <p>{m.description}</p>}
          {m.sound_cue && <p>Sound: {m.sound_cue}</p>}
          {s.evidence && <p className="italic">Why: {s.evidence}</p>}
        </div>
      )}
      {s.tags.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1" aria-label="Suggested tags">
          {s.tags.map((t) => rejected
            ? <Badge key={t.proposal_id} variant="outline">{t.name}</Badge>
            : (
              <label key={t.proposal_id} className="cursor-pointer">
                <input type="checkbox" className="peer sr-only" checked={tagPicked(t.proposal_id)} onChange={() => onTagPick(t.proposal_id)} aria-label={`Tag ${t.name}`} />
                <Badge variant={tagPicked(t.proposal_id) ? 'secondary' : 'outline'} className={cn(!tagPicked(t.proposal_id) && 'line-through opacity-60')}>{t.category}/{t.name}</Badge>
              </label>
            ))}
        </div>
      )}
      {s.unresolved_tags?.length > 0 && <p className="mt-1 text-xs text-muted-foreground">
        Awaiting taxonomy approval · {s.unresolved_tags.join(', ')}. Resolve these names before acceptance to include them.
      </p>}
      {unavailable ? <p className="mt-1 text-xs text-amber-600">Media changed. This suggestion can only be rejected.</p> : s.stale && <p className="mt-1 text-xs text-amber-600">The file changed after this was suggested. Audition it before accepting.</p>}
    </li>
  )
}

function checkTimesToMs(edit, durationMs) {
  const t = checkTimes(edit.start, edit.end, durationMs)
  return t.error ? null : { start_ms: t.start, end_ms: t.end }
}

/**
 * Suggestions from agents for one file. Shows each proposed value next to what exists now; nothing is applied until
 * a person accepts it, and accepting never marks the file reviewed. `onAudition({start_ms,end_ms})` plays the range.
 */
export default function SuggestionsPanel({ file, onAudition, className, catalogRun }) {
  const qc = useQueryClient()
  const { data, error, isLoading } = useQuery({ queryKey: proposalsKey(file.id), queryFn: () => getProposals(file.id), enabled: file.file_type === 'video' })
  const durationMs = Math.round((file.duration || 0) * 1000)
  const [picked, setPicked] = useState(() => new Set())     // moment/field proposal ids
  const [tagOff, setTagOff] = useState(() => new Set())     // tag proposal ids the reviewer turned off
  const [edits, setEdits] = useState({})                    // proposal id -> { title, start, end }
  const [errors, setErrors] = useState({})
  const [showRejected, setShowRejected] = useState(false)

  const suggestions = useMemo(() => (data?.suggestions ?? []).filter((s) => catalogRun == null || s.run?.catalog_run === catalogRun), [data, catalogRun])
  const pending = suggestions.filter((s) => s.decision === 'pending')
  const rejected = suggestions.filter((s) => s.decision === 'rejected')
  const fields = catalogRun != null ? [] : (data?.fields ?? []).filter((f) => f.decision === 'pending')
  const measurements = catalogRun != null ? [] : data?.measurements ?? []
  // Keep manual deselections when a background refresh resolves pending taxonomy names.
  const seen = React.useRef(new Set())
  useEffect(() => {
    const ids = [...pending, ...fields].map((s) => s.proposal_id)
    const added = ids.filter((id) => !seen.current.has(id))
    seen.current = new Set(ids)
    if (added.length) setPicked((cur) => new Set([...cur, ...added]))
  }, [data, catalogRun]) // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => {
    qc.invalidateQueries({ queryKey: proposalsKey(file.id) })
    qc.invalidateQueries({ queryKey: ['moments', String(file.id)] })
    qc.invalidateQueries({ queryKey: ['file', String(file.id)] })
    qc.invalidateQueries({ queryKey: ['pending-proposals'] })
    qc.invalidateQueries({ queryKey: ['catalog'] })
  }
  const decide = useMutation({
    mutationFn: (body) => decideProposals(file.id, body),
    onSuccess: (r) => {
      refresh()
      const n = r.accepted ? `Accepted ${r.accepted}` : r.rejected ? `Rejected ${r.rejected}` : `Reopened ${r.reopened}`
      toast(n, r.activity_id ? { action: { label: 'Undo', onClick: () => undoDecision(r.activity_id) } } : undefined)
    },
    onError: (e) => toast.error(e.body?.code === 'stale_revision' ? 'Changed somewhere else. Reloaded.' : e.message),
  })
  const undoDecision = (activityId) => revertActivity(activityId).then(refresh).catch((e) => toast.error(e.message))

  if (catalogRun != null && isLoading) return <p>Loading proposals…</p>
  if (error) return <p role="alert">{error.message}</p>
  if (catalogRun != null && !pending.length && !rejected.length) return <p>No pending decisions for this clip.</p>
  if (!data || (!pending.length && !rejected.length && !fields.length && !measurements.length)) return null

  const startEdit = (s) => setEdits((cur) => ({ ...cur, [s.proposal_id]: { title: s.moment.title, start: formatMs(s.moment.start_ms), end: formatMs(s.moment.end_ms) } }))
  const accept = (list) => {
    const body = { accept: [], reject: [], edits: {} }
    const errs = {}
    for (const item of list) {
      body.accept.push(item.proposal_id)
      if (item.moment) {
        for (const t of item.tags) (tagOff.has(t.proposal_id) ? body.reject : body.accept).push(t.proposal_id)
        const e = edits[item.proposal_id]
        if (e) {
          const t = checkTimes(e.start, e.end, durationMs)
          if (t.error) { errs[item.proposal_id] = t.error; continue }
          if (!e.title.trim()) { errs[item.proposal_id] = 'Give it a title'; continue }
          body.edits[item.proposal_id] = { start_ms: t.start, end_ms: t.end, title: e.title.trim(), revision: item.moment.revision }
        }
      }
    }
    setErrors(errs)
    if (Object.keys(errs).length) return
    decide.mutate(body)
  }
  const selectedPending = [...pending, ...fields].filter((x) => picked.has(x.proposal_id) && !(x.stale && x.run?.catalog_run != null))
  const toggle = (id) => setPicked((cur) => { const n = new Set(cur); n.has(id) ? n.delete(id) : n.add(id); return n })
  const toggleTag = (id) => setTagOff((cur) => { const n = new Set(cur); n.has(id) ? n.delete(id) : n.add(id); return n })

  return (
    <section className={cn('grid gap-2 rounded-lg border border-primary/30 bg-primary/5 p-2.5', className)} aria-label="Suggestions from agents">
      <h3 className="flex items-center gap-1.5 text-xs font-semibold"><RiSparklingLine className="size-3.5 text-primary" /> Suggested by an agent
        {pending.length + fields.length > 0 && <Badge className="h-4 px-1">{pending.length + fields.length}</Badge>}</h3>
      <p className="text-xs text-muted-foreground">Nothing here is applied yet, and accepting does not mark the clip reviewed.</p>

      {fields.map((f) => (
        <div key={f.proposal_id} className="rounded-lg border bg-background p-2 text-xs">
          <label className="flex items-center gap-2 font-medium"><input type="checkbox" className="size-4" checked={picked.has(f.proposal_id)} onChange={() => toggle(f.proposal_id)} aria-label="Select suggested description" /> Description</label>
          <div className="mt-1 grid grid-cols-2 gap-2">
            <div><p className="text-[0.6875rem] uppercase tracking-wide text-muted-foreground">Now</p><p className={f.current ? '' : 'text-muted-foreground'}>{f.current || '(empty)'}</p></div>
            <div><p className="text-[0.6875rem] uppercase tracking-wide text-muted-foreground">Suggested</p><p>{f.proposed}</p></div>
          </div>
          {f.evidence && <p className="mt-1 italic text-muted-foreground">Why: {f.evidence}</p>}
        </div>
      ))}

      <ul className="grid gap-1.5">
        {pending.map((s) => (
          <div key={s.proposal_id} className="grid gap-1">
            <SuggestionRow s={s} durationMs={durationMs} picked={picked.has(s.proposal_id)} onPick={() => toggle(s.proposal_id)}
              tagPicked={(id) => !tagOff.has(id)} onTagPick={toggleTag} onAudition={onAudition}
              edit={edits[s.proposal_id]} onEdit={(e) => setEdits((cur) => ({ ...cur, [s.proposal_id]: e }))} error={errors[s.proposal_id]} />
            <div className="flex justify-end gap-1">
              {!edits[s.proposal_id] && !(s.stale && s.run?.catalog_run != null) && <Button variant="ghost" size="xs" onClick={() => startEdit(s)}>Edit bounds</Button>}
              <Button variant="ghost" size="xs" onClick={() => decide.mutate({ reject: [s.proposal_id] })} disabled={decide.isPending}><RiCloseLine data-icon="inline-start" /> Reject</Button>
            </div>
          </div>
        ))}
      </ul>

      {(pending.length > 0 || fields.length > 0) && (
        <div className="flex items-center justify-between gap-2">
          <Button size="sm" disabled={!selectedPending.length || decide.isPending} onClick={() => accept(selectedPending)}>
            <RiCheckLine data-icon="inline-start" /> Accept selected ({selectedPending.length})
          </Button>
          {fields.length > 0 && <Button variant="ghost" size="xs" onClick={() => decide.mutate({ reject: fields.map((f) => f.proposal_id) })}>Reject description</Button>}
        </div>
      )}

      {measurements.length > 0 && (
        <div className="text-xs">
          <p className="font-medium">Measured</p>
          <ul className="mt-0.5 grid gap-0.5 text-muted-foreground">
            {measurements.map((m) => (
              <li key={m.proposal_id}>{m.name}: <span className="text-foreground">{m.value}{m.unit ? ` ${m.unit}` : ''}</span> <span title="How it was measured">({m.method})</span>{m.start_ms != null && <> at {formatMs(m.start_ms)}–{formatMs(m.end_ms)}</>}</li>
            ))}
          </ul>
        </div>
      )}

      {rejected.length > 0 && (
        <div>
          <Button variant="ghost" size="xs" aria-expanded={showRejected} onClick={() => setShowRejected((v) => !v)}>{showRejected ? 'Hide' : 'Show'} rejected ({rejected.length})</Button>
          {showRejected && (
            <ul className="mt-1 grid gap-1.5">
              {rejected.map((s) => (
                <div key={s.proposal_id} className="grid gap-1">
                  <SuggestionRow s={s} durationMs={durationMs} onAudition={onAudition} tagPicked={() => false} />
                  <div className="flex justify-end"><Button variant="ghost" size="xs" onClick={() => decide.mutate({ reopen: [s.proposal_id] })}><RiArrowGoBackLine data-icon="inline-start" /> Reopen</Button></div>
                </div>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
