import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Empty, EmptyTitle } from '@/components/ui/empty.jsx'
import LoadError from '@/components/LoadError.jsx'
import PageHeader from '@/components/PageHeader.jsx'
import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { RiAddLine } from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import NewRun from '@/components/catalog/NewRun.jsx'
import { CompletionReport, Estimates, select } from '@/components/catalog/Report.jsx'
import Results, { labels } from '@/components/catalog/Results.jsx'
import { RunDecision, BulkReview } from '@/components/catalog/Review.jsx'
import { useCatalogRuns } from '@/hooks/useCatalogRuns.js'
import { useAuth } from '@/context/AuthContext.jsx'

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
  const { data, error, refetch, mutation } = useCatalogRuns({
    enabled: isAdmin,
    creating,
    onCreated: (runId) => { setId(runId); closeForm(runId) },
    onDone: () => setConfirm(null),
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
  const processed = run && run.total - run.counts.pending - run.counts.watching
  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 text-xs md:p-6">
      {error && <LoadError title="Live updates unavailable" error={error} retry={refetch} />}
      <PageHeader title="AI Catalog" className="justify-between">
        {!creating && (
          <Button onClick={() => setCreating(true)}>
            <RiAddLine />
            New run
          </Button>
        )}
      </PageHeader>
      {creating && (
        <NewRun initial={state?.selection} data={data} send={send} busy={busy} close={() => closeForm(id)} />
      )}
      {!run && !creating && (
        <div className="space-y-2 border-y py-8">
          <h2 className="text-base font-semibold">Catalog your videos with an MCP agent</h2>
          <p className="max-w-xl leading-relaxed text-muted-foreground">
            Start with one technical test, then preview a 20-video pilot. The agent downloads each original for
            full-video review. Existing tags stay in place and you can check uncertain results here.
          </p>
        </div>
      )}
      {run && !creating && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <select aria-label="Run" value={run.id} className={select} onChange={(e) => setId(Number(e.target.value))}>
              {data.runs.map((r) => (
                <option key={r.id} value={r.id}>
                  #{r.id} · {r.name} · {r.state}
                </option>
              ))}
            </select>
            {run.state !== 'undone' && (
              <div className="flex flex-wrap gap-2">
                {['paused', 'active'].includes(run.state) && (
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() => (run.state === 'paused' ? openDecision('resume') : action('pause'))}
                  >
                    {run.state === 'paused' ? 'Resume' : 'Pause'}
                  </Button>
                )}
                {!!run.retryable_failures && (
                  <Button disabled={busy} variant="outline" onClick={() => action('retry')}>
                    Retry failures
                  </Button>
                )}
                <Button variant="ghost" disabled={busy} onClick={() => openDecision('undo')}>
                  Undo run
                </Button>
              </div>
            )}
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="text-sm font-medium">
              {processed} of {run.total} processed
            </h2>
            <span className="text-muted-foreground">
              {run.applied} tags applied · {run.created} created
            </span>
          </div>
          <progress
            aria-label="Videos processed"
            className="block h-2 w-full accent-primary"
            max={run.total}
            value={processed}
          />
          <dl className="grid grid-cols-3 gap-3 sm:grid-cols-5">
            {Object.entries(labels).map(([key, label]) => (
              <div key={key}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-lg font-medium tabular-nums">{run.counts[key]}</dd>
              </div>
            ))}
          </dl>
          <Estimates run={run} />
          {!!run.generate_moments && !data.moments_enabled && run.state !== 'undone' && (
            <p role="alert">Enable Moments in Settings before continuing this run or reviewing its proposals.</p>
          )}
          <CompletionReport key={run.id} run={run} />
          {run.state !== 'undone' && run.counts.review > 0 && (
            <BulkReview key={'review-' + run.id} run={run} send={send} busy={busy} />
          )}
          {run.state === 'active' && (
            <p className="leading-relaxed text-muted-foreground">
              Authorize sharing these originals before launching the Codex worker for run <strong>#{run.id}</strong>.
              Use a catalog-only token from Settings → Agent API.
            </p>
          )}
        </section>
      )}
      {run && !creating && (
        <Results key={run.id} run={run} send={send} busy={busy} momentsEnabled={data.moments_enabled} />
      )}
      {!creating && (
        <details className="border-y py-3">
          <summary className="cursor-pointer text-sm font-medium">Category rules</summary>
          <p className="my-3 text-muted-foreground">
            Agents can apply existing tags. Choose how they handle new names across all runs.
          </p>
          {data.categories.map((c) => (
            <label className="flex items-center justify-between gap-2 py-1" key={c.id}>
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
        </details>
      )}
      {run && confirm && (
        <RunDecision mode={confirm} run={run} close={() => setConfirm(null)} send={send} busy={busy} />
      )}
    </div>
  )
}
