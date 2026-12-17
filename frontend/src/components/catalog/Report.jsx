import React, { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button.jsx'
import { catalog } from '@/api/client.js'
import { formatSecs } from '@/components/library/FilterBar.jsx'
import { formatMs } from '@/lib/moments.js'
import { isDraft } from '@/lib/catalogDraft.js'

export const select = 'h-7 min-w-0 max-w-full rounded-md border bg-background px-2 text-xs'
const number = (v) => (v == null ? 'Unknown' : v.toLocaleString())
const usd = (v) => (v == null ? 'Unknown' : '$' + v.toFixed(v !== 0 && Math.abs(v) < 0.1 ? 4 : 2))
const time = (v) => (v == null ? 'Unknown' : formatSecs(v))
const pricing = {
  manual: 'entered rate',
  reported: 'reported cost',
  estimated: 'API-equivalent estimate',
  mixed: 'reported and estimated',
}
const range = (w) => formatMs(w.start_ms) + ' – ' + formatMs(w.end_ms)
const summary = 'cursor-pointer font-medium'

function Metrics({ values }) {
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3 md:grid-cols-4">
      {Object.entries(values).map(([label, value]) => (
        <div key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="font-medium tabular-nums">{value ?? 'Unknown'}</dd>
        </div>
      ))}
    </dl>
  )
}

function Details({ title, children }) {
  return (
    <details>
      <summary className={summary}>{title}</summary>
      <div className="mt-1 max-h-52 overflow-auto rounded bg-muted/40 p-2 [overflow-wrap:anywhere]">{children}</div>
    </details>
  )
}

export function Selection({ selection: s }) {
  if (!s) return <p>The original selection criteria are unavailable for this run.</p>
  const groups = new Map()
  for (const { file_id, reason } of s.excluded) {
    if (!groups.has(reason)) groups.set(reason, [])
    groups.get(reason).push(file_id)
  }
  return (
    <div className="space-y-2">
      <p className="font-medium">
        {s.selected_ids.length} selected · {s.matching} matching · {time(s.total_duration)} of footage ·{' '}
        {s.total_bytes == null ? 'Size unknown' : number(Math.round(s.total_bytes / 1e4) / 100) + ' MB'}
      </p>
      {s.estimate && (
        <p className="text-muted-foreground">
          Initial estimate · {s.estimate.seconds == null ? 'Time unknown' : time(s.estimate.seconds)} ·{' '}
          {s.estimate.cost == null ? 'Cost unknown' : usd(s.estimate.cost) + ' from ' + pricing[s.estimate.basis]}
        </p>
      )}
      {!!s.overlaps?.length && (
        <Details title="Outstanding work in other runs">
          {s.overlaps.map(({ file_id, run_id }) => (
            <p key={run_id + '-' + file_id}>
              Clip #{file_id} · Run #{run_id}
            </p>
          ))}
        </Details>
      )}
      <Details title="Selected video IDs">{s.selected_ids.join(', ') || 'None'}</Details>
      <Details title={'Excluded videos (' + s.excluded.length + ')'}>
        {Array.from(groups, ([reason, ids]) => (
          <p key={reason}>
            <strong>
              {reason} ({ids.length})
            </strong>{' '}
            · {ids.join(', ')}
          </p>
        ))}
        {!groups.size && 'None'}
      </Details>
      <Details title={'Previously analyzed (' + s.previously_completed.length + ')'}>
        {s.previously_completed.join(', ') || 'None'}
      </Details>
    </div>
  )
}

export function Estimates({ run }) {
  const { estimate: e, usage: u = {}, quality: q, moments: m } = run
  const remains = run.counts.pending + run.counts.watching
  return (
    <div className="space-y-2">
      {run.state === 'undone' && <p>This run was undone. Results below show its history.</p>}
      {run.state !== 'undone' && run.pause_reason && !isDraft(run) && (
        <p role="alert" className="rounded-md bg-muted p-2 font-medium">
          Paused · {run.pause_reason}. Check results before resuming.
        </p>
      )}
      {run.state === 'finished' && (
        <p className="font-medium">
          Queue drained. Check review decisions, failures and coverage in the completion report.
        </p>
      )}
      {!!run.generate_moments && (
        <p>
          <strong>Moments</strong> · {m.proposed} proposed · {m.pending} pending · {m.accepted} accepted · {m.rejected}{' '}
          rejected
        </p>
      )}
      <p className="text-muted-foreground">
        Review below {Math.round(run.min_confidence * 100)}% · Consecutive failures {run.consecutive_failures}/
        {run.failure_limit} · New tags {run.new_names}/{run.tag_limit}
        {!!q?.checkpoint_interval && ' · Checkpoint ' + run.since_checkpoint + '/' + q.checkpoint_interval}
      </p>
      {run.state !== 'undone' && remains > 0 && (
        <p>
          <strong>
            {number(remains)} {remains === 1 ? 'clip' : 'clips'} left
          </strong>{' '}
          ·{' '}
          {e.seconds == null
            ? 'Time unknown'
            : (e.seconds < 360 ? 'Under 0.1 hours' : 'About ' + (e.seconds / 3600).toFixed(1) + ' hours') +
              ' for one worker (' +
              e.samples +
              ' samples)'}
          {run.counts.watching > 0 &&
            e.seconds != null &&
            ' · ETA ' + new Date(Date.now() + e.seconds * 1000).toLocaleString()}
          {e.tokens != null && ' · ' + number(e.tokens) + ' tokens'}
          {e.cost == null ? ' · Cost unknown' : ' · ' + usd(e.cost) + ' at ' + pricing[e.basis]}
        </p>
      )}
      <details className="rounded-lg border p-3">
        <summary className={summary}>
          Usage and cost · {u.total_tokens == null ? 'Tokens unknown' : number(u.total_tokens) + ' tokens'} ·{' '}
          {u.cost_usd != null
            ? usd(u.cost_usd) + ' reported'
            : u.estimated_cost_usd != null
              ? usd(u.estimated_cost_usd) + ' API-equivalent estimate'
              : 'Cost unknown'}
        </summary>
        <div className="mt-3 space-y-3">
          <Metrics
            values={{
              'Elapsed processing': time(u.elapsed_ms == null ? null : u.elapsed_ms / 1000),
              'Footage / work time': u.speed == null ? 'Unknown' : number(u.speed) + '×',
              'Input tokens': number(u.input_tokens),
              'Cached input': number(u.cached_input_tokens),
              'Output tokens': number(u.output_tokens),
              'Reasoning tokens': number(u.reasoning_tokens),
              'Retry tokens': number(u.retry_tokens),
              Retries: number(u.retries),
              'Retry cost': usd(u.retry_cost_usd),
              'Reported cost': usd(u.cost_usd),
              'API-equivalent estimate': usd(u.estimated_cost_usd),
              'Average per video': usd(u.avg_cost_video),
              'Average per min of footage': usd(u.avg_cost_minute),
              'Projected total': usd(u.total_projected_cost),
              ...(run.reconciliation?.tokens ? { 'Reconciled tokens': number(run.reconciliation.tokens.amount) } : {}),
              ...(run.reconciliation?.usd ? { 'Reconciled USD': usd(run.reconciliation.usd.amount) } : {}),
              ...(run.token_budget != null ? { 'Token budget left': number(u.remaining_tokens) } : {}),
              ...(run.cost_budget != null ? { 'USD budget left': usd(u.remaining_usd) } : {}),
            }}
          />
          <p className="text-muted-foreground">
            {u.basis && 'Cost basis · ' + pricing[u.basis] + '. '}
            {u.unknown_attempts > 0 && u.unknown_attempts + ' attempts lack usage data. '}
            Estimates are approximate. Cached input and reasoning tokens are subsets of input and output.
          </p>
        </div>
      </details>
    </div>
  )
}

export function CompletionReport({ run }) {
  const [open, setOpen] = useState(false)
  const { data, error } = useQuery({
    queryKey: ['catalog', run.id, 'report'],
    queryFn: () => catalog('/' + run.id + '/report?limit=1'),
    enabled: open,
    refetchInterval: open ? 10000 : false,
  })
  const a = data?.audit
  const current = data?.run
  return (
    <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className={summary}>Completion report</summary>
      {error && <p role="alert">{error.message}</p>}
      {open && !data && !error && <p>Checking the snapshot…</p>}
      {open && a && (
        <div className="mt-3 space-y-3">
          <p className="font-medium">
            {a.queue_drained ? 'Queue drained' : 'Work remains'} ·{' '}
            {a.reconciled ? 'Snapshot reconciled' : 'Snapshot has outstanding checks'}
          </p>
          <Metrics
            values={{
              'Snapshot videos': current.total,
              Cataloged: current.counts.done,
              'Needs review': current.counts.review,
              Failed: current.counts.failed,
              Pending: current.counts.pending,
              'Active leases': current.counts.watching,
              Excluded: a.excluded,
              'Changed media': a.changed,
              'Complete coverage': a.coverage.complete,
              'Incomplete coverage': a.coverage.incomplete,
              Unverifiable: a.coverage.unverifiable,
              'Missing AI descriptions': a.missing_description,
              'Analyzed for Moments': a.moments_analyzed,
              'Proposed Moments': current.moments.proposed,
              'Pending Moments': current.moments.pending,
              'Accepted Moments': current.moments.accepted,
              'Rejected Moments': current.moments.rejected,
              'Applied tags': a.applied,
              'Suggested tags': a.suggested,
              'New names': a.created,
              'Unresolved tags': a.unresolved,
              'Unresolved Moment labels': a.unresolved_moment_labels,
            }}
          />
          <p className="text-muted-foreground">
            Coverage records describe tool delivery. A model declaration alone cannot verify coverage. See each video
            below for details.
          </p>
          {a.library && (
            <Details title="Current library across all runs">
              <Metrics
                values={{
                  'Available videos': a.library.eligible,
                  Analyzed: a.library.analyzed,
                  'Still to analyze': a.library.unanalyzed,
                  Cataloged: a.library.cataloged,
                  'Complete coverage': a.library.complete,
                  'Missing descriptions': a.library.missing_description,
                  'Analyzed for Moments': a.library.moments_analyzed,
                }}
              />
              <p className="mt-2">Each current revision counts once. Analyzed includes videos awaiting tag review.</p>
            </Details>
          )}
          <Details title="Original selection">
            <Selection selection={data.selection} />
          </Details>
          {data.selection?.options && (
            <Details title="Run configuration">
              <pre className="whitespace-pre-wrap">{JSON.stringify(data.selection.options, null, 2)}</pre>
            </Details>
          )}
          {data.snapshot && (
            <Details title="Style guide and taxonomy at creation">
              <pre className="whitespace-pre-wrap">{JSON.stringify(data.snapshot, null, 2)}</pre>
            </Details>
          )}
          <Button variant="outline" render={<a href={'/api/catalog/' + run.id + '/export'} download />}>
            Export full report (JSON)
          </Button>
        </div>
      )}
    </details>
  )
}

export function Coverage({ item }) {
  const [expanded, setExpanded] = useState(false)
  const c = item.coverage
  if (!c && !item.attempts) return null
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className={summary}>
        Coverage · {c?.status || 'unverifiable'}
        {c && (c.source === 'cli' ? ' · CLI telemetry' : ' · Model report')}
      </summary>
      {expanded && (
        <div className="mt-1 space-y-1 text-muted-foreground">
          <p>
            {[item.model, item.reasoning_effort, item.prompt_version, item.methodology].filter(Boolean).join(' · ')}
          </p>
          <p>
            {item.attempts} lease attempts · Media revision {item.revision} · {time(item.duration)}
          </p>
          <p>
            Full viewing declared ·{' '}
            {item.watched_full_video == null ? 'Unknown' : item.watched_full_video ? 'Yes' : 'No'}
          </p>
          {item.previous_failures?.length > 0 && (
            <Details title={'Previous failures (' + item.previous_failures.length + ')'}>
              {item.previous_failures.map((f, i) => (
                <p key={i}>
                  {f.recorded_at} UTC · {f.failure_code} · {f.evidence}
                </p>
              ))}
            </Details>
          )}
          {!c ? (
            <p>No coverage record.</p>
          ) : (
            <>
              <p>
                {formatMs(c.duration_ms)} original duration · Audio {c.audio_status} · {c.windows.length} windows
              </p>
              {c.failures.map((f, i) => (
                <p key={i} className="text-destructive">
                  {f}
                </p>
              ))}
              {!!c.uncovered.length && <p>Video gaps · {c.uncovered.map(range).join(', ')}</p>}
              {!!c.audio_uncovered.length && <p>Audio gaps · {c.audio_uncovered.map(range).join(', ')}</p>}
              <Details title="Windows and follow-up inspections">
                {c.windows.map((w, i) => (
                  <p key={i}>
                    {range(w)}
                    {w.detail && ' · Detail'} · {w.pages} pages {w.pagination_complete ? 'complete' : 'incomplete'}
                    {w.frames && ' · ' + w.fps + ' fps requested · ' + number(w.frame_count) + ' frames returned'}
                    {w.audio && ' · Audio'}
                  </p>
                ))}
              </Details>
            </>
          )}
          {!!item.withdrawn_moments?.length && (
            <Details title="Withdrawn Moment evidence">
              {item.withdrawn_moments.map((m) => (
                <p key={m.proposal_id}>
                  {range(m)} · {m.title} · {m.evidence}
                </p>
              ))}
            </Details>
          )}
          {!!item.previous_failures?.length && (
            <Details title="Earlier failures">
              {item.previous_failures.map((f, i) => (
                <p key={i}>
                  {f.recorded_at} · {f.failure_code} · {f.evidence}
                </p>
              ))}
            </Details>
          )}
          {item.usage && (
            <Details title="Usage">
              <pre className="whitespace-pre-wrap">{JSON.stringify(item.usage, null, 2)}</pre>
            </Details>
          )}
        </div>
      )}
    </details>
  )
}

export function UndoPreview({ run, close, undo, busy }) {
  const { data, error, isFetching } = useQuery({
    queryKey: ['catalog', run.id, 'undo-preview'],
    queryFn: () => catalog('/' + run.id + '/undo-preview'),
    staleTime: 0,
    gcTime: 0,
  })
  const changes = data && {
    'Cancel active leases': data.cancel_leases,
    'Remove tag assignments': data.remove_links,
    'Remove unused names': data.remove_tags,
    'Hide AI descriptions': data.hide_descriptions,
    'Withdraw pending Moments': data.moments.remove,
    'Keep names': data.preserve_tags,
    'Keep AI descriptions': data.preserve_descriptions,
    'Keep Moments and decisions': data.moments.preserve,
  }
  return (
    <>
      {error && <p role="alert">{error.message}</p>}
      {isFetching && <p>Checking current ownership…</p>}
      {changes && (
        <div className="space-y-2 overflow-auto">
          {Object.entries(changes)
            .filter(([, rows]) => Array.isArray(rows))
            .map(([label, rows]) => (
              <Details key={label} title={label + ' (' + rows.length + ')'}>
                {rows.length
                  ? rows.map((row, i) => (
                      <p key={i} className="border-b py-1 last:border-none">
                        {Object.entries(row)
                          .filter(([, v]) => v != null)
                          .map(([k, v]) => k.replaceAll('_', ' ') + ' ' + v)
                          .join(' · ')}
                      </p>
                    ))
                  : 'None'}
              </Details>
            ))}
        </div>
      )}
      <p>
        Human edits, accepted Moments and historical evidence stay in place. Review accepted Moments separately in the
        player.
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={!data?.undo_hash || isFetching || !!error || busy}
          onClick={() => undo(data.undo_hash)}
        >
          Confirm undo
        </Button>
      </div>
    </>
  )
}
