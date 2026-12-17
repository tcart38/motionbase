import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Empty, EmptyTitle } from '@/components/ui/empty.jsx'
import LoadError from '@/components/LoadError.jsx'
import PageHeader from '@/components/PageHeader.jsx'
import React, { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RiAddLine, RiArrowRightUpLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Textarea } from '@/components/ui/textarea.jsx'
import NewRun from '@/components/catalog/NewRun.jsx'
import { CompletionReport, Estimates, Coverage, select } from '@/components/catalog/Report.jsx'
import { RunDecision, MomentReview, BulkReview } from '@/components/catalog/Review.jsx'
import { catalog } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'

const labels = {
  pending: 'Queued',
  watching: 'In progress',
  done: 'Cataloged',
  review: 'Needs review',
  failed: 'Failed',
}

function ReviewOptions({ suggestions, review, busy, initial }) {
  const [description, setDescription] = useState(initial ?? '')
  const [actions, setActions] = useState({})
  return (
    <>
      <label className="grid gap-1">
        AI description
        <Textarea value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />
        <span className="text-muted-foreground">Clear to discard. The original caption stays unchanged.</span>
      </label>
      {suggestions.map((tag, i) => (
        <div key={i} className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {tag.category} / {tag.name} · {tag.confidence == null ? 'Unscored' : Math.round(tag.confidence * 100) + '%'}
            {tag.near && <span className="block text-muted-foreground">Similar to {tag.near}</span>}
            {tag.evidence && <span className="block text-muted-foreground">{tag.evidence}</span>}
          </span>
          <select
            aria-label={'Decision for ' + tag.name}
            className={select}
            value={actions[i] || 'skip'}
            onChange={(e) => setActions({ ...actions, [i]: e.target.value })}
          >
            <option value="skip">Skip</option>
            {tag.near && <option value="merge">Use {tag.near} and remember</option>}
            <option value="accept">Apply {tag.name}</option>
          </select>
        </div>
      ))}
      <Button
        variant="outline"
        disabled={busy}
        onClick={() =>
          review(
            suggestions.map((_, i) => actions[i] || 'skip'),
            description.trim() || null,
          )
        }
      >
        Save decisions
      </Button>
    </>
  )
}

function Description({ item, run, send, busy }) {
  const [edit, setEdit] = useState(null)
  const editable = !item.changed && item.status === 'done' && run.state !== 'undone'
  if (edit && editable) {
    const ai_description = edit.value.trim() || null
    const changed = edit.previous !== item.ai_description
    return (
      <div className="space-y-2">
        <label className="grid gap-1">
          AI description
          <Textarea value={edit.value} maxLength={2000} onChange={(e) => setEdit({ ...edit, value: e.target.value })} />
        </label>
        <p className="text-muted-foreground">Clear to discard. Edits are preserved on undo.</p>
        {changed && <p role="alert">The description changed. Reopen the editor to see the latest version.</p>}
        <Button
          variant="outline"
          disabled={busy || changed || ai_description === edit.previous}
          onClick={() =>
            send('/' + run.id + '/description/' + item.file_id, { ai_description, previous: edit.previous }, () =>
              setEdit(null),
            )
          }
        >
          {ai_description ? 'Save description' : 'Discard description'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => setEdit(null)}>
          Cancel
        </Button>
      </div>
    )
  }
  return (
    <>
      {item.ai_description && (
        <p>
          <strong>AI description</strong>
          {!!item.description_edited && ' (edited)'} · {item.ai_description}
        </p>
      )}
      {editable && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => setEdit({ previous: item.ai_description, value: item.ai_description ?? '' })}
        >
          {item.ai_description ? 'Edit description' : 'Add description'}
        </Button>
      )}
    </>
  )
}

function Results({ run, send, busy, momentsEnabled }) {
  const [audition, setAudition] = useState(null)
  const [filter, setFilter] = useState('')
  const [pages, setPages] = useState([0])
  const after = pages.at(-1)
  const { data, error, refetch } = useQuery({
    queryKey: ['catalog', run.id, filter, after],
    queryFn: () => catalog('/' + run.id + '/items?state=' + filter + '&after=' + after),
    refetchInterval: 5000,
  })
  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
        <h2 className="text-sm font-semibold">Videos</h2>
        <select
          className={select}
          aria-label="Filter results"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value)
            setPages([0])
          }}
        >
          <option value="">All results</option>
          <option value="moments">Pending Moment decisions</option>
          {Object.entries(labels).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {error && <LoadError title="Could not load results" error={error} retry={refetch} />}
      {!error && data?.items.length === 0 && <p className="py-5 text-muted-foreground">No matching videos.</p>}
      {audition && <MomentReview item={audition} run={run} close={() => setAudition(null)} />}
      <ul className="divide-y">
        {data?.items.map((item) => {
          const suggestions = JSON.parse(item.proposals || '[]')
          const result = JSON.parse(item.result || '{}')
          const reviewing = item.status === 'review' && !item.changed && run.state !== 'undone'
          const review = (choices, ai_description) =>
            send('/' + run.id + '/review/' + item.file_id, { approve: true, choices, ai_description })
          return (
            <li key={item.file_id} className="space-y-2 py-3 [overflow-wrap:anywhere]">
              <div className="flex items-center justify-between gap-4">
                <Link className="flex min-w-0 items-center gap-1 hover:underline" to={'/player/' + item.file_id}>
                  <span className="truncate">
                    #{item.file_id} · {item.filename}
                  </span>
                  <RiArrowRightUpLine className="size-3 shrink-0" />
                </Link>
                <span
                  className={'shrink-0 ' + (item.status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}
                >
                  {labels[item.status]}
                </span>
              </div>
              {!!item.changed && (
                <p className="text-destructive">
                  Original media changed or unavailable. Results refer to the earlier revision.
                </p>
              )}
              {item.failure_code && (
                <p className="text-destructive">
                  {item.failure_code === 'media_changed'
                    ? 'Media changed · include in next run'
                    : 'Failure · ' + item.failure_code}
                </p>
              )}
              {item.status === 'watching' && (
                <p>
                  Leased by {item.owner} until {new Date(item.expires).toLocaleString()}
                </p>
              )}
              <Coverage item={item} />
              {result.warnings?.map((warning, i) => (
                <p className="font-medium" key={i}>
                  {warning}
                </p>
              ))}
              {!reviewing && <Description item={item} run={run} send={send} busy={busy} />}
              {!!result.scores?.length && (
                <details>
                  <summary className="cursor-pointer">Tag confidence and evidence ({result.scores.length})</summary>
                  {result.scores.map((score, i) => (
                    <p className="mt-1" key={i}>
                      <strong>{score.label}</strong> ·{' '}
                      {score.confidence == null ? 'Unscored' : Math.round(score.confidence * 100) + '%'}
                      {score.evidence && ' · ' + score.evidence}
                    </p>
                  ))}
                </details>
              )}
              {item.evidence && (
                <p className="break-words text-muted-foreground">
                  {[item.owner, item.model, item.evidence].filter(Boolean).join(' · ')}
                </p>
              )}
              {!!result.added?.length && <p>Added · {result.added.join(', ')}</p>}
              {!!result.accepted?.length && <p>Approved · {result.accepted.join(', ')}</p>}
              {!!result.conflicts?.length && <p>Kept existing selection instead of {result.conflicts.join(', ')}</p>}
              {reviewing && (
                <ReviewOptions suggestions={suggestions} review={review} busy={busy} initial={item.ai_description} />
              )}
              {!!item.moment_decisions?.length && (
                <details>
                  <summary className="cursor-pointer">Moment decisions · Run #{run.id}</summary>
                  {item.moment_decisions.map((m) => (
                    <p key={m.proposal_id} className="mt-1">
                      {m.decision} ·{' '}
                      {m.deleted_at ? (
                        'Deleted'
                      ) : (
                        <Link
                          className="underline"
                          to={'/player/' + item.file_id + '?start_ms=' + m.start_ms + '&end_ms=' + m.end_ms}
                        >
                          {m.title}
                        </Link>
                      )}
                    </p>
                  ))}
                </details>
              )}
              {!!item.moments_analyzed && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-muted-foreground">
                    Moments · {item.moments.proposed} proposed · {item.moments.pending} pending ·{' '}
                    {item.moments.accepted} accepted · {item.moments.rejected} rejected
                  </span>
                  {momentsEnabled &&
                    run.state !== 'undone' &&
                    (item.moments.pending > 0 || item.moments.rejected > 0) && (
                      <Button variant="outline" onClick={() => setAudition(item)}>
                        Review Moments
                      </Button>
                    )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      <div className="flex flex-wrap gap-2">
        {pages.length > 1 && (
          <Button variant="outline" onClick={() => setPages(pages.slice(0, -1))}>
            Previous
          </Button>
        )}
        {data?.more && (
          <Button variant="outline" onClick={() => setPages([...pages, data.items.at(-1).file_id])}>
            Next 50
          </Button>
        )}
      </div>
    </section>
  )
}

export default function Catalog() {
  const { isAdmin } = useAuth()
  const qc = useQueryClient()
  const { state } = useLocation()
  const navigate = useNavigate()
  const [id, setId] = useState(state?.runId ?? null)
  const [creating, setCreating] = useState(!!state?.selection)
  const closeForm = (runId) => {
    setCreating(false)
    navigate('/catalog', { replace: true, state: { runId } })
  }
  const [confirm, setConfirm] = useState(null)
  const { data, error, refetch } = useQuery({
    queryKey: ['catalog'],
    queryFn: () => catalog(),
    enabled: isAdmin,
    refetchInterval: creating ? false : 5000,
  })
  const mutation = useMutation({
    mutationFn: ({ path, body }) => catalog(path, body),
    onSuccess: (result, { path }) => {
      if (!path) {
        setId(result.id)
        closeForm(result.id)
      }
      setConfirm(null)
      for (const key of ['catalog', 'file', 'files', 'tags', 'categories', 'proposals', 'moments', 'pending-proposals'])
        qc.invalidateQueries({ queryKey: [key] })
    },
    onError: (e) => {
      toast.error(e.message)
      if (e.status === 409) qc.invalidateQueries({ queryKey: ['catalog'] })
    },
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
