import LoadError from '@/components/LoadError.jsx'
import PageHeader from '@/components/PageHeader.jsx'
import React, { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { RiDeleteBinLine, RiArrowGoBackLine, RiCloseLine, RiFilmLine, RiPlayFill } from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Checkbox } from '@/components/ui/checkbox.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty.jsx'
import ConfirmAction from '@/components/ConfirmAction.jsx'
import PlayerDialog from '@/components/library/PlayerDialog.jsx'
import { getFiles, purgeFiles, thumbnailUrl } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'
import { useBulkActions } from '@/hooks/useBulkActions.js'
import DurationBadge from '@/components/DurationBadge.jsx'

const PAGE_SIZE = 200
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`

export default function Trash() {
  const bulk = useBulkActions()
  const { isAdmin } = useAuth()
  const [selected, setSelected] = useState(() => new Set())
  const [confirm, setConfirm] = useState(null)
  const [playing, setPlaying] = useState(null)

  const [busy, setBusy] = useState(false)
  const load = (page) => getFiles({ trash: '1', sort: 'date_added', order: 'desc', limit: PAGE_SIZE, page })
  const query = useInfiniteQuery({
    queryKey: ['files', 'trash'],
    initialPageParam: 1,
    queryFn: ({ pageParam }) => load(pageParam),
    getNextPageParam: (last) => last.page * last.limit < last.total ? last.page + 1 : undefined,
  })
  const pages = query.data?.pages ?? []
  const files = pages.flatMap((page) => page.files)
  const total = pages[0]?.total ?? 0
  const chosen = files.filter((f) => selected.has(f.id))
  const targets = chosen.length ? chosen : null

  const toggle = (id) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })

  const apply = async (list, deleting) => {
    setBusy(true)
    try {
      // Snapshot IDs before changing the list so pagination cannot skip files or purge later arrivals.
      const items = [...(list ?? files)]
      if (!list) {
        for (let page = pages.length + 1; page <= Math.ceil(total / PAGE_SIZE); page++) {
          items.push(...(await load(page)).files)
        }
        if (items.length !== total || new Set(items.map((f) => f.id)).size !== total) {
          throw new Error('Trash changed. Check the list and try again.')
        }
      }
      for (let i = 0; i < items.length; i += 500) {
        const batch = items.slice(i, i + 500)
        if (!deleting) {
          if (!await bulk.restoreFiles(batch)) break
          continue
        }
        const res = await purgeFiles({ file_ids: batch.map((f) => f.id) })
        if (res.purged) toast.success(`Permanently deleted ${plural(res.purged, 'file')}`)
        if (res.failed?.length) toast.error(`${plural(res.failed.length, 'file')} could not be deleted: ${res.failed[0].error}. They stay in the Trash.`)
      }
      setSelected(new Set())
    } catch (err) {
      toast.error(err.message)
    } finally {
      bulk.refresh()
      setBusy(false)
    }
  }

  const purge = (list) => setConfirm({
    title: `Permanently delete ${plural(list?.length ?? total, 'file')}?`,
    description: 'This deletes the files from the media folder and cannot be undone.',
    confirmLabel: 'Delete forever',
    onConfirm: () => apply(list, true),
  })

  if (query.isError && !query.isFetchNextPageError) return (
    <div className="space-y-4 p-4">
      <PageHeader title="Trash" />
      <LoadError title="Could not load Trash" error={query.error} retry={query.refetch} />
    </div>
  )

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <PageHeader title="Trash">
        <span className="text-xs text-muted-foreground">{query.isLoading ? 'Loading…' : plural(total, 'file')}</span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {selected.size > 0 && <Button variant="ghost" onClick={() => setSelected(new Set())}><RiCloseLine data-icon="inline-start" /> Clear selection</Button>}
          <Button variant="outline" disabled={busy || !files.length} onClick={() => apply(targets, false)}>
            <RiArrowGoBackLine data-icon="inline-start" /> {chosen.length ? `Restore ${chosen.length}` : `Restore all (${total})`}
          </Button>
          {isAdmin && <Button variant="destructive" disabled={busy || !files.length} onClick={() => purge(targets)}>
            <RiDeleteBinLine data-icon="inline-start" /> {chosen.length ? `Delete ${chosen.length} forever` : `Empty Trash (${total})`}
          </Button>}
        </div>
      </PageHeader>
      <p className="text-xs text-muted-foreground">
        Deleted videos stay on disk and are hidden everywhere else (including from AI agents) until you restore them{isAdmin ? ' or delete them forever' : ' (only an administrator can delete forever)'}.
      </p>

      {query.isLoading ? (
        <Skeleton className="h-48" />
      ) : files.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><RiDeleteBinLine /></EmptyMedia>
            <EmptyTitle>Trash is empty</EmptyTitle>
            <EmptyDescription>Deleted videos show up here so you can restore them.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="grid auto-rows-max min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] content-start gap-3 overflow-y-auto p-1">
          {files.map((f) => {
            const thumb = thumbnailUrl(f)
            return (
              <li key={f.id} className="relative overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
                <label className="relative block w-full aspect-video cursor-pointer bg-muted">
                  {thumb ? <img src={thumb} alt="" loading="lazy" className="absolute inset-0 size-full object-cover opacity-80" /> : <RiFilmLine className="absolute inset-0 m-auto size-6 text-muted-foreground" />}
                  <Checkbox className="absolute left-2 top-2" checked={selected.has(f.id)} onCheckedChange={() => toggle(f.id)} aria-label={`Select ${f.filename}`} />
                  <DurationBadge seconds={f.duration} />
                </label>
                {f.file_type === 'video' && (
                  <div className="pointer-events-none absolute inset-x-0 top-0 flex aspect-video items-center justify-center">
                    <Button size="icon-lg" variant="ghost" className="pointer-events-auto rounded-full bg-black/55 text-white hover:bg-black/75 hover:text-white" aria-label={`Play ${f.filename}`} title="Play" onClick={() => setPlaying(f)}><RiPlayFill /></Button>
                  </div>
                )}
                <div className="flex items-center gap-1 p-2">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-xs" title={f.filename}>{f.filename}</span>
                  <Button disabled={busy} size="icon-lg" variant="ghost" aria-label={`Restore ${f.filename}`} title="Restore" onClick={() => apply([f], false)}><RiArrowGoBackLine /></Button>
                  {isAdmin && <Button disabled={busy} size="icon-lg" variant="ghost" className="text-destructive" aria-label={`Delete ${f.filename} forever`} title="Delete forever" onClick={() => purge([f])}><RiDeleteBinLine /></Button>}
                </div>
              </li>
            )
          })}
          {query.hasNextPage && (
            <li className="col-span-full space-y-2 text-center">
              {query.isFetchNextPageError && (
                <p role="alert" className="text-xs text-destructive">Could not load more: {query.error?.message || 'request failed'}</p>
              )}
              <Button variant="outline" disabled={busy || query.isFetching} onClick={() => query.fetchNextPage()}>
                {query.isFetchNextPageError ? 'Retry' : 'Load more'} ({files.length} of {total})
              </Button>
            </li>
          )}
        </ul>
      )}
      <PlayerDialog file={playing} onOpenChange={(o) => !o && setPlaying(null)} />
      <ConfirmAction request={confirm} onClose={() => setConfirm(null)} />
    </div>
  )
}
