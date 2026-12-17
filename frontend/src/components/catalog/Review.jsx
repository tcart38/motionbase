import React, { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog.jsx'
import VideoPlayer from '@/components/player/VideoPlayer.jsx'
import SuggestionsPanel from '@/components/player/SuggestionsPanel.jsx'
import { getFile } from '@/api/client.js'
import { UndoPreview } from './Report.jsx'
import { isDraft, draftCreator } from '@/lib/catalogDraft.js'

export function MomentReview({ item, run, close }) {
  const controller = useRef(null)
  const { data: file, error } = useQuery({
    queryKey: ['file', String(item.file_id)],
    queryFn: () => getFile(item.file_id),
  })
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="grid h-[min(90dvh,52rem)] w-[min(95vw,72rem)] grid-rows-[auto_1fr] sm:max-w-none">
        <div className="min-w-0 pr-6">
          <DialogTitle className="truncate">{item.filename}</DialogTitle>
          <DialogDescription>Moment decisions · Catalog run #{run.id}</DialogDescription>
        </div>
        {error && <p role="alert">{error.message}</p>}
        {!file && !error && <p>Loading clip…</p>}
        {file && (
          <div className="grid min-h-0 grid-cols-1 grid-rows-[minmax(0,2fr)_minmax(0,3fr)] gap-3 md:grid-cols-2 md:grid-rows-1">
            <div className="min-h-0 min-w-0">
              <VideoPlayer file={file} controllerRef={controller} autoPlay={false} />
            </div>
            <div className="min-h-0 overflow-auto">
              <SuggestionsPanel
                file={file}
                catalogRun={run.id}
                onAudition={(m) => controller.current?.playRange(m.start_ms, m.end_ms)}
              />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function RunDecision({ mode, run, close, send, busy }) {
  const undo = mode === 'undo'
  const submit = (event) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const reconcile = {}
    for (const metric of ['tokens', 'usd']) {
      const value = data.get('missing_' + metric)
      if (value) reconcile[metric] = { count: run.usage['unreconciled_' + metric], amount: Number(value) }
    }
    send('/' + run.id + '/resume', {
      ...(Object.keys(reconcile).length ? { reconcile } : {}),
      token_budget: Number(data.get('token_budget')) || null,
      cost_budget: Number(data.get('cost_budget')) || null,
    })
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-lg">
        <DialogTitle>
          {undo ? 'Undo preview' : isDraft(run) ? 'Approve and start' : 'Resume run'} · #{run.id}
        </DialogTitle>
        <DialogDescription>
          {undo
            ? 'Confirm the changes below before undoing this run.'
            : 'Review the checkpoint before authorizing more work.'}
        </DialogDescription>
        {undo ? (
          <UndoPreview
            run={run}
            busy={busy}
            close={close}
            undo={(undo_hash) => send('/' + run.id + '/undo', { confirm: true, undo_hash })}
          />
        ) : (
          <form className="space-y-3" onSubmit={submit}>
            {isDraft(run) ? (
              <p>Drafted by {draftCreator(run)}. Nothing has run yet: approving lets the worker start on this selection.</p>
            ) : (
              run.pause_reason && <p>{run.pause_reason}</p>
            )}
            <p>
              Resuming resets quality counters. Enter new total limits if needed. Clearing a limit disables that budget
              checkpoint. With a Codex subscription, use a token budget because dollar costs may be unavailable.
            </p>
            <label className="grid gap-1">
              Run budget (USD)
              <Input name="cost_budget" type="number" min="0.000001" step="any" defaultValue={run.cost_budget ?? ''} />
            </label>
            <label className="grid gap-1">
              Run budget (tokens)
              <Input name="token_budget" type="number" min="1" defaultValue={run.token_budget ?? ''} />
            </label>
            {['tokens', 'usd'].map((metric) => {
              const missing = run.usage['unreconciled_' + metric]
              if (!missing) return null
              return (
                <label className="grid gap-1" key={metric}>
                  Missing {metric === 'usd' ? 'USD' : 'tokens'} across {missing}{' '}
                  {missing === 1 ? 'decision' : 'decisions'}
                  <Input name={'missing_' + metric} type="number" min="0" step={metric === 'usd' ? 'any' : '1'} />
                  <span className="text-muted-foreground">
                    To use this budget, verify the missing amount with your provider. Enter only the extra spend beyond
                    the recorded totals. Leave blank if this budget is off.
                  </span>
                </label>
              )
            })}
            <div className="flex justify-end gap-2">
              <Button variant="outline" type="button" onClick={close}>
                Cancel
              </Button>
              <Button disabled={busy} type="submit">
                {isDraft(run) ? 'Approve and start' : 'Confirm resume'}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function BulkReview({ run, send, busy }) {
  const [plan, setPlan] = useState(null)
  const path = '/' + run.id + '/approve-reviews'
  const preview = (event) => {
    event.preventDefault()
    const min_confidence = Number(new FormData(event.currentTarget).get('confidence')) / 100
    send(path, { min_confidence, dry_run: true }, (result) => setPlan({ ...result, min_confidence }))
  }
  return (
    <details className="rounded-lg border p-3">
      <summary className="cursor-pointer font-medium">Bulk approval · {run.counts.review} awaiting review</summary>
      <p className="mt-3 text-muted-foreground">
        Across this run, approve clips with no conflicts where every tag meets the minimum. This publishes their AI
        descriptions. Moments still need individual review.
      </p>
      <form onSubmit={preview} className="mt-3 flex flex-wrap items-end gap-2">
        <label className="grid gap-1">
          Minimum confidence (%)
          <Input
            type="number"
            name="confidence"
            min="0"
            max="100"
            required
            defaultValue={90}
            onChange={() => setPlan(null)}
            disabled={busy}
          />
        </label>
        <Button type="submit" variant="outline" disabled={busy}>
          Preview approval
        </Button>
      </form>
      {plan && (
        <div aria-live="polite" className="mt-3 space-y-2 [overflow-wrap:anywhere]">
          <p className="font-medium tabular-nums">
            {plan.clips.length} eligible · {plan.skipped} skipped
          </p>
          <p>
            Tag assignments · {plan.assignments} &nbsp; AI descriptions · {plan.descriptions}
          </p>
          {!!plan.new_names.length && (
            <>
              <h3 className="font-medium">New names ({plan.new_names.length})</h3>
              <ul className="max-h-40 overflow-auto">
                {plan.new_names.map(({ label, count }) => (
                  <li key={label}>
                    {label} · {count} {count === 1 ? 'clip' : 'clips'}
                  </li>
                ))}
              </ul>
            </>
          )}
          {!!plan.clips.length && (
            <>
              <details>
                <summary className="cursor-pointer">
                  Clips and warnings ({plan.clips.filter((c) => c.warnings?.length).length} flagged)
                </summary>
                <ul className="max-h-52 divide-y overflow-auto">
                  {plan.clips.map((clip) => (
                    <li key={clip.file_id} className="py-2">
                      #{clip.file_id} · {clip.added.join(', ') || 'No new tags'}
                      <p>{clip.ai_description}</p>
                      <p className="font-medium">{clip.warnings?.join(' · ')}</p>
                    </li>
                  ))}
                </ul>
              </details>
              <Button
                disabled={busy}
                onClick={() => {
                  send(path, { min_confidence: plan.min_confidence, dry_run: false, preview_hash: plan.preview_hash })
                  setPlan(null)
                }}
              >
                {plan.clips.length === 1
                  ? 'Approve 1 eligible clip'
                  : 'Approve all ' + plan.clips.length + ' eligible clips'}
              </Button>
            </>
          )}
        </div>
      )}
    </details>
  )
}
