import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RiAddLine, RiArrowRightUpLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import ConfirmAction from '@/components/ConfirmAction.jsx'
import { catalog } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'

const select = 'min-w-0 max-w-full rounded-md border bg-background px-2 h-8 text-xs'
const labels = {
  pending: 'Queued',
  watching: 'In progress',
  done: 'Cataloged',
  review: 'Needs review',
  failed: 'Failed',
}

function NewRun({ folders, send, busy, close }) {
  const [scope, setScope] = useState('all')
  return (
    <form
      className="space-y-4 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        send('', {
          name: data.get('name'),
          scope,
          folder: Number(data.get('folder')),
          limit: Number(data.get('limit')) || null,
          min_confidence: Number(data.get('confidence')) / 100,
          failure_limit: Number(data.get('failures')),
          tag_limit: Number(data.get('tags')),
          unit_cost: data.get('cost') ? Number(data.get('cost')) : null,
        })
      }}
    >
      <h2 className="font-semibold">New cataloging run</h2>
      <div className="grid gap-3 sm:grid-cols-[2fr_2fr_1fr]">
        <label className="grid gap-1">
          Run name
          <Input required maxLength={120} name="name" defaultValue="Video pilot" className="h-8" />
        </label>
        <label className="grid gap-1">
          Videos
          <select className={select} value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="all">All videos, including reviewed</option>
            <option value="untagged">Untagged only</option>
            <option value="folder">Folder and subfolders</option>
          </select>
        </label>
        <label className="grid gap-1">
          Limit
          <Input name="limit" type="number" min="1" defaultValue="50" placeholder="All" className="h-8" />
        </label>
        {scope === 'folder' && (
          <select aria-label="Folder" className={select} name="folder" required defaultValue="">
            <option value="" disabled>
              Choose folder
            </option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.path}
              </option>
            ))}
          </select>
        )}
      </div>
      <fieldset className="border-t pt-3">
        <legend className="pr-2 font-medium">Review and checkpoints</legend>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <label className="grid gap-1">
            Min. confidence (%)
            <Input name="confidence" type="number" required min="0" max="100" defaultValue="80" />
          </label>
          <label className="grid gap-1">
            Consecutive failures
            <Input name="failures" type="number" required min="1" max="10000" defaultValue="3" />
          </label>
          <label className="grid gap-1">
            New tags per pause
            <Input name="tags" type="number" required min="1" max="10000" defaultValue="20" />
          </label>
          <label className="grid gap-1">
            USD per video
            <Input name="cost" type="number" min="0" step="any" placeholder="Optional" />
          </label>
        </div>
        <p className="mt-2 text-muted-foreground">
          Lower scores go to review. Either limit pauses the run. Resuming resets both counters.
        </p>
      </fieldset>
      <p className="text-muted-foreground">
        Leave the limit blank for every matching video. Creating a run queues videos for an MCP agent. It won’t start a
        model or send files.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} type="submit">
          Create run
        </Button>
        <Button type="button" variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function ReviewOptions({ suggestions, review, busy }) {
  const [actions, setActions] = useState({})
  return (
    <>
      {suggestions.map((tag, i) => (
        <div key={i} className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {tag.category} / {tag.name} · {tag.confidence == null ? 'Unscored' : Math.round(tag.confidence * 100) + '%'}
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
      <Button variant="outline" disabled={busy} onClick={() => review(suggestions.map((_, i) => actions[i] || 'skip'))}>
        {suggestions.length ? 'Save decisions' : 'Mark checked'}
      </Button>
    </>
  )
}

function Estimates({ run }) {
  const e = run.estimate
  if (run.state === 'undone') return <p>This run was undone. The video list shows its history.</p>
  return (
    <div className="space-y-1 text-muted-foreground">
      {run.pause_reason && (
        <p role="alert" className="mb-2 font-medium text-foreground">
          Automatically paused · {run.pause_reason}. Check results before resuming.
        </p>
      )}
      <p>
        Review below {Math.round(run.min_confidence * 100)}% · Failures in a row {run.consecutive_failures}/
        {run.failure_limit} · New tags {run.new_names}/{run.tag_limit}
      </p>
      {run.state !== 'finished' && (
        <p>
          Estimated remaining ·{' '}
          {e.seconds == null
            ? 'Waiting for first review'
            : Math.ceil(e.seconds / 60) + ' min for one worker (' + e.samples + ' samples)'}
          {e.tokens != null && ' · ' + e.tokens.toLocaleString() + ' tokens'}
          {e.cost != null
            ? ' · $' + e.cost.toFixed(2) + (e.basis === 'manual' ? ' at entered rate' : ' from reported costs')
            : ' · Cost unavailable'}
        </p>
      )}
    </div>
  )
}

function Results({ run, send, busy }) {
  const [filter, setFilter] = useState('')
  const [pages, setPages] = useState([0])
  const after = pages.at(-1)
  const { data, error } = useQuery({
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
          {Object.entries(labels).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {error && <p role="alert">{error.message}</p>}
      {data?.items.length === 0 && <p className="py-5 text-muted-foreground">No matching videos.</p>}
      <ul className="divide-y">
        {data?.items.map((item) => {
          const suggestions = JSON.parse(item.proposals || '[]')
          const result = JSON.parse(item.result || '{}')
          const review = (choices) => send('/' + run.id + '/review/' + item.file_id, { approve: true, choices })
          return (
            <li key={item.file_id} className="space-y-2 py-3 [overflow-wrap:anywhere]">
              <div className="flex items-center justify-between gap-4">
                <Link className="flex min-w-0 items-center gap-1 hover:underline" to={'/player/' + item.file_id}>
                  <span className="truncate">{item.filename}</span>
                  <RiArrowRightUpLine className="size-3 shrink-0" />
                </Link>
                <span
                  className={'shrink-0 ' + (item.status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}
                >
                  {labels[item.status]}
                </span>
              </div>
              {item.ai_description && (
                <p>
                  <strong>AI description</strong> · {item.ai_description}
                </p>
              )}
              {!!result.scores?.length && (
                <p>
                  {result.scores
                    .map(
                      (s) => s.label + ' ' + (s.confidence == null ? 'unscored' : Math.round(s.confidence * 100) + '%'),
                    )
                    .join(' · ')}
                </p>
              )}
              {item.evidence && (
                <p className="break-words text-muted-foreground">
                  {[item.owner, item.model, item.evidence].filter(Boolean).join(' · ')}
                </p>
              )}
              {!!result.added?.length && <p>Added · {result.added.join(', ')}</p>}
              {!!result.accepted?.length && <p>Approved · {result.accepted.join(', ')}</p>}
              {!!result.conflicts?.length && <p>Kept existing selection instead of {result.conflicts.join(', ')}</p>}
              {item.status === 'review' && run.state !== 'undone' && (
                <ReviewOptions suggestions={suggestions} review={review} busy={busy} />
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
  const [id, setId] = useState(null)
  const [creating, setCreating] = useState(false)
  const [confirm, setConfirm] = useState(null)
  const { data, error } = useQuery({
    queryKey: ['catalog'],
    queryFn: () => catalog(),
    enabled: isAdmin,
    refetchInterval: 5000,
  })
  const mutation = useMutation({
    mutationFn: ({ path, body }) => catalog(path, body),
    onSuccess: (result, { path }) => {
      if (!path) {
        setId(result.id)
        setCreating(false)
      }
      for (const key of ['catalog', 'file', 'files', 'tags', 'categories']) qc.invalidateQueries({ queryKey: [key] })
    },
    onError: (e) => toast.error(e.message),
  })
  if (!isAdmin || error || !data)
    return <p className="p-6">{!isAdmin ? 'Administrator access required' : error?.message || 'Loading runs…'}</p>
  const send = (path, body = {}) => mutation.mutate({ path, body })
  const run = data.runs.find((r) => r.id === id) || data.runs[0]
  const busy = mutation.isPending
  const action = (name) => send('/' + run.id + '/' + name, { confirm: name === 'undo' })
  const processed = run && run.total - run.counts.pending - run.counts.watching
  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 text-xs md:p-8">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">AI Catalog</h1>
        {!creating && (
          <Button onClick={() => setCreating(true)}>
            <RiAddLine />
            New run
          </Button>
        )}
      </header>
      {creating && <NewRun folders={data.folders} send={send} busy={busy} close={() => setCreating(false)} />}
      {!run && !creating && (
        <div className="space-y-2 border-y py-8">
          <h2 className="text-base font-semibold">Catalog your videos with an MCP agent</h2>
          <p className="max-w-xl leading-relaxed text-muted-foreground">
            Start with a 50-video pilot. The agent downloads each original for full-video review. Existing tags stay in
            place and you can check uncertain results here.
          </p>
        </div>
      )}
      {run && (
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
                    onClick={() => action(run.state === 'paused' ? 'resume' : 'pause')}
                  >
                    {run.state === 'paused' ? 'Resume' : 'Pause'}
                  </Button>
                )}
                {!!run.counts.failed && (
                  <Button disabled={busy} variant="outline" onClick={() => action('retry')}>
                    Retry failures
                  </Button>
                )}
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    setConfirm({
                      title: 'Undo this run?',
                      description:
                        'Remove tags applied by this run and unused names it created. Your own edits stay in place.',
                      confirmLabel: 'Undo run',
                      onConfirm: () => action('undo'),
                    })
                  }
                >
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
          {run.state === 'active' && (
            <p className="leading-relaxed text-muted-foreground">
              Connect Codex with a catalog-only token from Settings → Agent API. Ask it to use the MotionBase catalog
              skill for run <strong>#{run.id}</strong>.
            </p>
          )}
        </section>
      )}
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
      {run && <Results key={run.id} run={run} send={send} busy={busy} />}
      <ConfirmAction request={confirm} onClose={() => setConfirm(null)} />
    </div>
  )
}
