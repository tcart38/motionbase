import React, { useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog.jsx'
import VideoPlayer from '@/components/VideoPlayer.jsx'
import SuggestionsPanel from '@/components/SuggestionsPanel.jsx'
import { getFile } from '@/api/client.js'
import { UndoPreview } from './Report.jsx'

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
    send('/' + run.id + '/resume', {
      token_budget: Number(data.get('token_budget')) || null,
      cost_budget: Number(data.get('cost_budget')) || null,
    })
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-lg">
        <DialogTitle>
          {undo ? 'Undo preview' : 'Resume run'} · #{run.id}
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
            {run.pause_reason && <p>{run.pause_reason}</p>}
            <p>
              Resuming resets quality counters. Enter new total limits if needed. Clearing a limit disables that budget
              checkpoint.
            </p>
            <label className="grid gap-1">
              Run budget (USD)
              <Input name="cost_budget" type="number" min="0.000001" step="any" defaultValue={run.cost_budget ?? ''} />
            </label>
            <label className="grid gap-1">
              Run budget (tokens)
              <Input name="token_budget" type="number" min="1" defaultValue={run.token_budget ?? ''} />
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" type="button" onClick={close}>
                Cancel
              </Button>
              <Button disabled={busy} type="submit">
                Confirm resume
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
