import React, { useMemo } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { RiFilmLine } from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { searchMomentsApi, momentFrameUrl } from '@/api/client.js'
import { formatMs } from '@/lib/moments.js'

// Why a moment is in the results, in plain words: "pill (title), typography (tag)".
function why(m) {
  const bits = (m.matched?.words ?? []).map((w) => `${w.word} (${w.in.join(', ').replace('sound_cue', 'sound cue')})`)
  for (const t of m.matched?.tags ?? []) bits.push(t)
  return bits.join(' · ')
}

const isReady = (params) => !!(params.q || params.moment_tags)

/** The Moments search, run by the Library so it can restore the scroll position across its pages. */
export function useMomentSearch(params, enabled) {
  return useInfiniteQuery({
    queryKey: ['moments', 'search', params],
    queryFn: ({ pageParam }) => searchMomentsApi({ ...params, limit: 20, cursor: pageParam }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: enabled && isReady(params),
  })
}

/**
 * The Library's "Moments" view: files with the moments that match, grouped under each file with time chips.
 * Words and tags must all match the same moment; the Library's other filters (the whole-clip ones) only narrow the files.
 * `params` = the Library's query params (already URL-driven); `libraryQuery` is carried into the player link so
 * Back returns to this search.
 */
export default function MomentResults({ params, libraryQuery, query }) {
  const navigate = useNavigate()
  const ready = isReady(params)
  const files = useMemo(() => (query.data?.pages ?? []).flatMap((p) => p.files), [query.data])
  const first = query.data?.pages[0]

  const open = (fileId, m) => {
    const qs = new URLSearchParams(libraryQuery)
    if (m) { qs.set('start_ms', String(m.start_ms)); qs.set('end_ms', String(m.end_ms)) }
    navigate(`/player/${fileId}?${qs.toString()}`)
  }

  if (!ready) return <p className="py-8 text-center text-xs text-muted-foreground">Type words in the search box, or pick moment tags, to search the moments inside your clips.</p>
  if (query.isLoading) return <div className="grid gap-3 pb-4" aria-busy="true">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-xl" />)}</div>
  if (query.isError) return <p className="py-8 text-center text-xs text-destructive">{query.error.message} <Button size="sm" variant="outline" onClick={() => query.refetch()}>Try again</Button></p>
  if (files.length === 0) return <p className="py-8 text-center text-xs text-muted-foreground">No moments match. Every word and tag has to be on the same moment.</p>

  return (
    <div className="grid gap-3 pb-4">
      <p className="text-xs text-muted-foreground" aria-live="polite">{first.total_moments} moment{first.total_moments === 1 ? '' : 's'} in {first.total_files} clip{first.total_files === 1 ? '' : 's'}</p>
      {files.map((f) => (
        <section key={f.file_id} data-anchor={`moment-${f.file_id}`} className="rounded-xl border p-3" aria-label={f.filename}>
          <div className="flex items-center gap-3">
            {f.moments[0] && <img src={momentFrameUrl(f.moments[0])} alt="" loading="lazy" className="h-16 w-28 shrink-0 rounded-md bg-muted object-cover" />}
            <div className="min-w-0 flex-1">
              <button type="button" className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={() => open(f.file_id)}>{f.filename}</button>
              <p className="text-xs text-muted-foreground">{f.match_count} matching moment{f.match_count === 1 ? '' : 's'}</p>
            </div>
          </div>
          <ul className="mt-2 grid gap-1">
            {f.moments.map((m) => (
              <li key={m.id}>
                <button type="button" onClick={() => open(f.file_id, m)} aria-label={`Play ${m.title} at ${formatMs(m.start_ms)}`}
                  className="flex w-full items-start gap-2 rounded-md px-2 py-1 text-left hover:bg-muted">
                  <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border px-2 font-mono text-[0.6875rem] tabular-nums"><RiFilmLine className="size-3" />{formatMs(m.start_ms)}–{formatMs(m.end_ms)}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-xs font-medium">{m.title}{m.stale && <span className="ml-1 text-warning">(file changed)</span>}</span>
                    {why(m) && <span className="block truncate text-[0.6875rem] text-muted-foreground">Matched: {why(m)}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {f.match_count > f.moments.length && <p className="mt-1 text-[0.6875rem] text-muted-foreground">+ {f.match_count - f.moments.length} more in this clip</p>}
        </section>
      ))}
      {query.hasNextPage && <Button variant="outline" size="sm" className="justify-self-center" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>{query.isFetchingNextPage ? 'Loading…' : 'Show more clips'}</Button>}
    </div>
  )
}
