import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Empty, EmptyTitle } from '@/components/ui/empty.jsx'
import LoadError from '@/components/LoadError.jsx'
import PageHeader from '@/components/PageHeader.jsx'
import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { RiAddLine } from '@remixicon/react'
import { useQuery } from '@tanstack/react-query'
import { Badge } from '@/components/ui/badge.jsx'
import { Progress } from '@/components/ui/progress.jsx'
import { catalogBacklog } from '@/api/client.js'
import { isDraft, draftCreator } from '@/lib/catalogDraft.js'
import { Button } from '@/components/ui/button.jsx'
import NewRun from '@/components/catalog/NewRun.jsx'
import CopyPrompt from '@/components/catalog/CopyPrompt.jsx'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog.jsx'
import { CompletionReport, Estimates, select } from '@/components/catalog/Report.jsx'
import Results from '@/components/catalog/Results.jsx'
import { RunDecision, BulkReview } from '@/components/catalog/Review.jsx'
import { useCatalogRuns } from '@/hooks/useCatalogRuns.js'
import { useAuth } from '@/context/AuthContext.jsx'

const hours = (s) => (s < 3600 ? Math.max(1, Math.round(s / 60)) + ' min' : Math.round(s / 360) / 10 + ' h')
const processedOf = (run) => run.total - run.counts.pending - run.counts.watching
const status = (run) => {
  if (isDraft(run)) return 'Draft'
  if (run.state === 'active') return run.counts.watching ? 'Analyzing' : 'Waiting for your agent'
  return { paused: 'Paused', finished: 'Finished', undone: 'Undone' }[run.state]
}

function TagRules({ categories, send, busy, close }) {
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[85dvh] overflow-auto text-xs sm:max-w-md">
        <DialogTitle>Tag rules</DialogTitle>
        <DialogDescription>
          Agents can always apply existing tags. Choose what happens when one wants a new name.
        </DialogDescription>
        {categories.map((c) => (
          <label className="flex items-center justify-between gap-2" key={c.id}>
            {c.name}
            <select
              className={select}
              value={c.catalog_policy}
              disabled={busy}
              onChange={(e) => send('/policy/' + c.id, { policy: e.target.value })}
            >
              <option value="locked">Existing tags only</option>
              <option value="suggest">Suggest for approval</option>
              <option value="expand">Create automatically</option>
            </select>
          </label>
        ))}
      </DialogContent>
    </Dialog>
  )
}

export default function Catalog() {
  const { isAdmin } = useAuth()
  const { state } = useLocation()
  const navigate = useNavigate()
  const [id, setId] = useState(state?.runId ?? null)
  const [creating, setCreating] = useState(!!state?.selection)
  const closeForm = (runId) => {
    setCreating(false)
    navigate('/catalog', { replace: true, state: { runId } })
  }
  const [confirm, setConfirm] = useState(null)
  const [rules, setRules] = useState(false)
  const { data, error, refetch, mutation } = useCatalogRuns({
    enabled: isAdmin,
    creating,
    onCreated: (runId) => { setId(runId); closeForm(runId) },
    onDone: () => setConfirm(null),
  })
  const { data: backlog } = useQuery({
    queryKey: ['catalog', 'backlog'],
    queryFn: catalogBacklog,
    enabled: isAdmin,
    refetchInterval: creating ? false : 30_000,
  })
  if (!isAdmin || !data) return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-6">
      <PageHeader title="AI Catalog" />
      {!isAdmin ? <Empty><EmptyTitle>Administrator access required</EmptyTitle></Empty>
        : error ? <LoadError title="Could not load catalog runs" error={error} retry={refetch} />
        : <Skeleton className="h-40" aria-label="Loading runs" />}
    </div>
  )
  const send = (path, body = {}, onSuccess) => mutation.mutate({ path, body }, { onSuccess })
  const run = data.runs.find((r) => r.id === id) || data.runs[0]
  const busy = mutation.isPending || !!error
  const openDecision = (mode) => {
    // Keep the dialog bound to this run even if another admin creates a new run during polling.
    setId(run.id)
    setConfirm(mode)
  }
  const action = (name) => send('/' + run.id + '/' + name)
  const draft = isDraft(run)
  const processed = run && processedOf(run)
  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 text-xs md:p-6">
      {error && <LoadError title="Live updates unavailable" error={error} retry={refetch} />}
      <PageHeader title="AI Catalog" className="justify-between">
        <div className="flex gap-2">
          <Button variant="ghost" onClick={() => setRules(true)}>
            Tag rules
          </Button>
          {!creating && (
            <Button variant="outline" onClick={() => setCreating(true)}>
              <RiAddLine />
              New run
            </Button>
          )}
        </div>
      </PageHeader>
      {creating && (
        <NewRun initial={state?.selection} data={data} send={send} busy={busy} close={() => closeForm(id)} />
      )}
      {!creating && (
        <section className="space-y-2 rounded-lg bg-muted p-3" aria-labelledby="ask">
          <h2 id="ask" className="text-sm font-semibold">
            Ask your agent
          </h2>
          {backlog && (
            <p role="status">
              {backlog.videos
                ? backlog.videos +
                  (backlog.videos === 1 ? ' video' : ' videos') +
                  ' not yet cataloged' +
                  (backlog.total_duration > 0 ? ' (about ' + hours(backlog.total_duration) + ')' : '')
                : 'Every video is cataloged.'}
            </p>
          )}
          {backlog?.videos > 0 && <CopyPrompt text="Analyze all the MotionBase videos that haven’t been analyzed yet." />}
          <CopyPrompt text="Re-analyze my whole MotionBase library and add anything new you find." />
          <p className="text-muted-foreground">
            Your agent sends the original videos to its AI provider. Not connected yet?{' '}
            <Link className="underline" to="/settings?tab=agent">
              Connect one in Settings
            </Link>
            .
          </p>
        </section>
      )}
      {run && !creating && (
        <section className="space-y-3" aria-label="Current run">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{run.name}</h2>
              <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
                Run #{run.id}
                <Badge variant={draft ? 'default' : 'secondary'}>{status(run)}</Badge>
              </p>
            </div>
            {run.state !== 'undone' && (
              <div className="flex flex-wrap gap-2">
                {['paused', 'active'].includes(run.state) && (
                  <Button
                    disabled={busy}
                    variant={run.state === 'paused' ? 'default' : 'outline'}
                    onClick={() => (run.state === 'paused' ? openDecision('resume') : action('pause'))}
                  >
                    {draft ? 'Approve and start' : run.state === 'paused' ? 'Resume' : 'Pause'}
                  </Button>
                )}
                {!!run.retryable_failures && (
                  <Button disabled={busy} variant="outline" onClick={() => action('retry')}>
                    Retry failures
                  </Button>
                )}
                <Button variant="ghost" disabled={busy} onClick={() => openDecision('undo')}>
                  {draft ? 'Discard draft' : 'Undo run'}
                </Button>
              </div>
            )}
          </div>
          {draft && <p>Drafted by {draftCreator(run)}. Nothing runs until you approve it.</p>}
          {run.state === 'undone' && <p>This run was undone. Results below show its history.</p>}
          {run.state === 'paused' && !draft && run.pause_reason && (
            <p role="alert" className="rounded-md border border-destructive/40 p-2 font-medium">
              Paused: {run.pause_reason}. Check the results before resuming.
            </p>
          )}
          <Progress aria-label="Videos processed" value={run.total ? (100 * processed) / run.total : 0} />
          <p className="tabular-nums">
            <strong>
              {processed} of {run.total} analyzed
            </strong>
            <span className="text-muted-foreground">
              {run.counts.watching > 0 && ' · ' + run.counts.watching + ' in progress'}
              {run.counts.review > 0 && ' · ' + run.counts.review + ' to review'}
              {run.counts.failed > 0 && ' · ' + run.counts.failed + ' failed'}
              {run.applied > 0 && ' · ' + run.applied + ' tags added'}
            </span>
          </p>
          {run.state === 'active' && <CopyPrompt text={'Do MotionBase catalog run #' + run.id + '.'} />}
          {!!run.generate_moments && !data.moments_enabled && run.state !== 'undone' && (
            <p role="alert">Enable Moments in Settings before continuing this run or reviewing its proposals.</p>
          )}
          {run.state !== 'undone' && run.counts.review > 0 && (
            <BulkReview key={'review-' + run.id} run={run} send={send} busy={busy} />
          )}
          <details key={run.id}>
            <summary className="cursor-pointer font-medium">Run details</summary>
            <div className="mt-3 space-y-3">
              <Estimates run={run} />
              <CompletionReport run={run} />
            </div>
          </details>
        </section>
      )}
      {run && !creating && (
        <Results key={run.id} run={run} send={send} busy={busy} momentsEnabled={data.moments_enabled} />
      )}
      {!creating && data.runs.length > 1 && (
        <section>
          <h2 className="border-b pb-2 text-sm font-semibold">All runs</h2>
          <ul className="divide-y">
            {data.runs.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  aria-current={r.id === run.id || undefined}
                  className="flex w-full flex-wrap justify-between gap-x-3 px-2 py-2 text-left hover:bg-muted aria-[current]:bg-muted aria-[current]:font-medium"
                  onClick={() => setId(r.id)}
                >
                  <span className="min-w-0 truncate">
                    #{r.id} · {r.name}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {status(r)} · {processedOf(r)}/{r.total}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {rules && <TagRules categories={data.categories} send={send} busy={busy} close={() => setRules(false)} />}
      {run && confirm && (
        <RunDecision mode={confirm} run={run} close={() => setConfirm(null)} send={send} busy={busy} />
      )}
    </div>
  )
}
