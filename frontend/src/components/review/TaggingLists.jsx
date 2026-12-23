import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RiCheckDoubleLine, RiFilmLine, RiHistoryLine, RiSparklingLine } from '@remixicon/react'
import { toast } from 'sonner'
import ConfirmAction from '@/components/ConfirmAction.jsx'
import LoadError from '@/components/LoadError.jsx'
import AcceptConfident from '@/components/review/AcceptConfident.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { catalog, getAiHistory, getAiQueue, thumbnailUrl } from '@/api/client.js'
import { useAiActions, useAiStatus } from '@/hooks/useAi.js'
import { absoluteTime, relativeTime } from '@/lib/people.js'

const videos = (n) => `${n} ${n === 1 ? 'video' : 'videos'}`

const useQueue = () => useQuery({ queryKey: ['ai', 'queue'], queryFn: getAiQueue, refetchInterval: 5000 })

/** Runs that a connected AI app started. People can stop, resume or undo them here. */
function useRuns() {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ['catalog'], queryFn: () => catalog(), refetchInterval: 15_000 })
  const act = useMutation({
    mutationFn: ({ path, body = {} }) => catalog(path, body),
    onSuccess: () => qc.invalidateQueries(),
    onError: (e) => toast.error(e.message),
  })
  return { runs: data?.runs ?? [], act }
}

function Section({ title, children }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}

const List = ({ children }) => <ul className="divide-y rounded-lg border">{children}</ul>

function VideoRow({ file, detail, children }) {
  const thumb = thumbnailUrl(file)
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 p-2">
      <Link to={`/player/${file.id}`} className="group flex min-w-0 flex-1 basis-56 items-center gap-3 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
        <span className="flex h-11 w-[4.5rem] shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground">
          {thumb ? <img src={thumb} alt="" loading="lazy" className="size-full object-cover" /> : <RiFilmLine className="size-4" />}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-xs font-medium group-hover:underline">{file.filename}</span>
          {detail && <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>}
        </span>
      </Link>
      <span className="flex shrink-0 gap-1.5">{children}</span>
    </li>
  )
}

const Loading = () => <div className="space-y-2" aria-label="Loading">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-14" />)}</div>

export function TaggingList() {
  const { data, error, refetch } = useQueue()
  const { data: status } = useAiStatus()
  const { runs, act } = useRuns()
  const ai = useAiActions()
  const [ask, setAsk] = useState(null)
  if (error && !data) return <LoadError title="Could not load the queue" error={error} retry={refetch} />
  if (!data || !status) return <Loading />

  const off = status.engine === 'off'
  const { untagged, unseen, waiting } = status.counts
  const agentRuns = runs.filter((r) => !r.app && ['active', 'paused'].includes(r.state))
  const tagAll = (which, n, what) => setAsk({
    title: `Tag ${videos(n)}?`,
    description: `This looks at ${what}. The videos, or pictures from them, go to the AI you set up, which may cost money. You can pause at any time.`,
    confirmLabel: `Tag ${videos(n)}`, variant: 'default',
    onConfirm: () => ai.tag({ waiting: which }),
  })

  return (
    <>
      {!off && unseen > 0 && (
        <section className="flex flex-wrap items-center gap-2 rounded-lg bg-muted p-3" aria-label="Videos not tagged yet">
          <p className="min-w-0 flex-1 basis-60 text-xs">
            {untagged > 0 && <><strong className="font-medium">{videos(untagged)}</strong> without tags. </>}
            AI has not looked at {videos(unseen)} yet.
          </p>
          {untagged > 0 && <Button onClick={() => tagAll('untagged', untagged, 'every video that has no tags')}>Tag {untagged} without tags</Button>}
          {unseen > untagged && <Button variant="outline" onClick={() => tagAll('unseen', unseen, 'every video AI has not seen, also those you tagged yourself. Your tags stay')}>Tag all {unseen}</Button>}
        </section>
      )}

      {data.tagging.length > 0 && (
        <Section title="Now">
          <List>
            {data.tagging.map((f) => (
              <VideoRow key={f.id} file={f} detail={!f.owner || f.owner === 'MotionBase AI' ? 'Looking at the video…' : `By ${f.owner}`}>
                <Button size="sm" variant="ghost" onClick={() => ai.cancel([f.id])}>Stop</Button>
              </VideoRow>
            ))}
          </List>
        </Section>
      )}

      {data.waiting.length > 0 && (
        <Section title={`Waiting (${waiting})`}>
          <List>
            {data.waiting.map((f, i) => (
              <VideoRow key={f.id} file={f}>
                {i > 0 && <Button size="sm" variant="outline" onClick={() => ai.tag({ file_ids: [f.id] })}>Tag next</Button>}
                <Button size="sm" variant="ghost" aria-label={`Remove ${f.filename} from the queue`} onClick={() => ai.cancel([f.id])}>Remove</Button>
              </VideoRow>
            ))}
          </List>
          {waiting > data.waiting.length && <p className="text-xs text-muted-foreground">And {waiting - data.waiting.length} more.</p>}
        </Section>
      )}

      {agentRuns.length > 0 && (
        <Section title="Started by a connected AI app">
          <List>
            {agentRuns.map((r) => {
              const left = r.counts.pending + r.counts.watching
              const budget = /budget/i.test(r.pause_reason ?? '')
              return (
                <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
                  <div className="min-w-0 flex-1 basis-56 text-xs">
                    <p className="font-medium [overflow-wrap:anywhere]">{r.name}</p>
                    <p className="text-muted-foreground tabular-nums">
                      {r.total - left} of {r.total} done{r.state === 'paused' ? ` · Paused${r.pause_reason ? `: ${r.pause_reason.replace(/^Draft: /, '')}` : ''}` : ` · Run #${r.id}`}
                    </p>
                  </div>
                  {r.state === 'active'
                    ? <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => act.mutate({ path: `/${r.id}/pause` })}>Pause</Button>
                    : <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/${r.id}/resume`, body: budget ? { token_budget: null, cost_budget: null } : {} })}>{budget ? 'Resume without a limit' : 'Resume'}</Button>}
                </li>
              )
            })}
          </List>
        </Section>
      )}

      {!data.tagging.length && !data.waiting.length && !agentRuns.length && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><RiSparklingLine /></EmptyMedia>
            <EmptyTitle>{off ? 'Let AI tag your videos' : 'Nothing is being tagged'}</EmptyTitle>
            <EmptyDescription>
              {off
                ? 'Use an API key, your own AI server, or the worker container. AI then adds tags, a description and a clear file name.'
                : status.auto_tag ? 'New videos start here by themselves. To tag one now, open it and choose Tag with AI.' : 'Open a video and choose Tag with AI, or select several in the Library.'}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {off ? <Button render={<Link to="/settings?tab=ai" />}>Set up AI tagging</Button> : <Button variant="outline" render={<Link to="/library" />}>Open library</Button>}
          </EmptyContent>
        </Empty>
      )}
      <ConfirmAction request={ask} onClose={() => setAsk(null)} />
    </>
  )
}

export function FailedList() {
  const { data, error, refetch } = useQueue()
  const ai = useAiActions()
  if (error && !data) return <LoadError title="Could not load the list" error={error} retry={refetch} />
  if (!data) return <Loading />
  const { failed } = data
  if (!failed.length) return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon"><RiCheckDoubleLine /></EmptyMedia>
        <EmptyTitle>No problems</EmptyTitle>
        <EmptyDescription>Videos that AI could not tag show up here with the reason.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Trying again starts the video over. “Never tag” leaves it alone from now on.</p>
        {failed.length > 1 && <Button variant="outline" onClick={() => ai.tag({ file_ids: failed.map((f) => f.id) })}>Try all {failed.length} again</Button>}
      </div>
      <List>
        {failed.map((f) => (
          <VideoRow key={f.id} file={f} detail={f.reason.title + (f.reason.detail ? `: ${f.reason.detail}` : '')}>
            <Button size="sm" variant="outline" onClick={() => ai.tag({ file_ids: [f.id] })}>Try again</Button>
            <Button size="sm" variant="ghost" onClick={() => ai.neverTag(f, true)}>Never tag</Button>
          </VideoRow>
        ))}
      </List>
    </>
  )
}

export function HistoryList() {
  const { act } = useRuns()
  const [ask, setAsk] = useState(null)
  const query = useInfiniteQuery({
    queryKey: ['ai', 'history'],
    queryFn: ({ pageParam }) => getAiHistory(pageParam),
    initialPageParam: undefined,
    getNextPageParam: (last) => (last.batches.length === 30 ? last.batches.at(-1).id : undefined),
  })
  if (query.isError && !query.data) return <LoadError title="Could not load the history" error={query.error} retry={query.refetch} />
  if (!query.data) return <Loading />
  const batches = query.data.pages.flatMap((p) => p.batches)

  // The server says exactly what an undo would change; nothing happens until the person confirms.
  const askUndo = async (b) => {
    try {
      const plan = await catalog(`/${b.id}/undo-preview`)
      const parts = [
        [plan.remove_links.length, 'tag', 'tags', 'removed'], [plan.restore_names.length, 'file name', 'file names', 'changed back'],
        [plan.hide_descriptions.length, 'description', 'descriptions', 'removed'], [plan.reset_reviews.length, 'video', 'videos', 'moved back to To review'],
      ].filter(([n]) => n).map(([n, one, many, verb]) => `${n} ${n === 1 ? one : many} ${verb}`)
      setAsk({
        title: 'Undo this tagging?',
        description: `${parts.length ? parts.join(', ') + '. ' : ''}Tags you added or changed yourself stay.`,
        confirmLabel: 'Undo',
        onConfirm: () => act.mutate({ path: `/${b.id}/undo`, body: { confirm: true, undo_hash: plan.undo_hash } }, { onSuccess: () => toast.success('Tagging undone') }),
      })
    } catch (err) { toast.error(err.message) }
  }

  if (!batches.length) return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon"><RiHistoryLine /></EmptyMedia>
        <EmptyTitle>Nothing tagged yet</EmptyTitle>
        <EmptyDescription>What AI tagged shows up here, and you can undo it.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
  return (
    <>
      <List>
        {batches.map((b) => {
          const n = b.done + b.review
          return (
            <li key={b.id} className="space-y-2 p-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="min-w-0 flex-1 basis-56 text-xs">
                  <p className="font-medium [overflow-wrap:anywhere]">{!b.app ? b.name : n === 1 ? b.sample : `${videos(n)}, including ${b.sample}`}</p>
                  <p className="text-muted-foreground">
                    <time title={absoluteTime(b.created_at)}>{relativeTime(b.created_at)}</time>
                    {!b.app && ` · ${videos(n)} by a connected app`}
                    {b.renamed > 0 && ` · ${b.renamed} renamed`}
                    {b.review > 0 && b.state !== 'undone' && ` · ${b.review} to review`}
                    {b.failed > 0 && ` · ${b.failed} failed`}
                  </p>
                </div>
                {!b.app && <Button size="sm" variant="ghost" render={<a href={`/api/catalog/${b.id}/export`} download />}>Report</Button>}
                {b.state === 'undone'
                  ? <span className="text-xs text-muted-foreground">Undone</span>
                  : <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => askUndo(b)}>Undo</Button>}
              </div>
              {b.review > 1 && b.state !== 'undone' && <AcceptConfident run={b} act={act} />}
            </li>
          )
        })}
      </List>
      {query.hasNextPage && <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>Show older</Button>}
      <ConfirmAction request={ask} onClose={() => setAsk(null)} />
    </>
  )
}
