import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet.jsx'
import LoadError from '@/components/LoadError.jsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  RiInboxLine, RiCheckDoubleLine, RiSkipForwardLine, RiArrowGoBackLine, RiFolderTransferLine, RiFolderLine,
  RiImageLine, RiArrowUpSLine, RiArrowDownSLine, RiMoreLine, RiSparklingLine,
} from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Badge } from '@/components/ui/badge.jsx'
import { Kbd } from '@/components/ui/kbd.jsx'
import { ScrollArea } from '@/components/ui/scroll-area.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group.jsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty.jsx'
import VideoPlayer from '@/components/player/VideoPlayer.jsx'
import TagEditor from '@/components/tags/TagEditor.jsx'
import NotesEditor, { SaveIndicator } from '@/components/player/NotesEditor.jsx'
import MoveToFolderDialog from '@/components/library/MoveToFolderDialog.jsx'
import QueueList from '@/components/review/QueueList.jsx'
import QuickTagDialog from '@/components/review/QuickTagDialog.jsx'
import AiSuggestions from '@/components/review/AiSuggestions.jsx'
import AiMenuItems from '@/components/review/AiMenuItems.jsx'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.jsx'
import SuggestionsPanel from '@/components/player/SuggestionsPanel.jsx'
import { getFile, getFiles, streamUrl, thumbnailUrl, getSettings, getPendingProposals, patchFile } from '@/api/client.js'
import { useTaxonomy } from '@/hooks/useTaxonomy.js'
import { useHotkeys } from '@/hooks/useHotkeys.js'
import { useFolders } from '@/hooks/useFolders.js'
import { useBulkActions } from '@/hooks/useBulkActions.js'
import { folderPath } from '@/lib/folders.js'
import { uploaderLabel } from '@/lib/people.js'
import { useAuth } from '@/context/AuthContext.jsx'

const PAGE_SIZE = 50
const FILTERS = [
  { value: 'all', label: 'All', status: undefined },
  { value: 'ai', label: 'Seen by AI', status: 'ai_suggestions' },
  { value: 'new', label: 'Not tagged', status: 'untagged' },
]
// Keys this page binds; the video player must leave these alone.
const RESERVED = ['k', 'm', 'l']

/** Files waiting for a person: watch, fix the tags, confirm, next. */
export default function ReviewQueue() {
  const qc = useQueryClient()
  const bulk = useBulkActions()
  const { enabled: loginOn } = useAuth()
  const { groups } = useTaxonomy()
  const { data: folderData } = useFolders()

  const [filter, setFilter] = useState('all')
  const status = FILTERS.find((f) => f.value === filter).status

  const query = useInfiniteQuery({
    queryKey: ['files', 'inbox', status ?? 'all'],
    queryFn: ({ pageParam }) => getFiles({ view: 'inbox', status, sort: 'date_added', order: 'desc', keyset: '1', cursor: pageParam, limit: PAGE_SIZE }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  })
  const files = useMemo(() => {
    const seen = new Set()
    return (query.data?.pages ?? []).flatMap((p) => p.files).filter((f) => !seen.has(f.id) && seen.add(f.id))
  }, [query.data])
  const total = query.data?.pages[0]?.total ?? 0

  const [queueOpen, setQueueOpen] = useState(false)

  // ----- Current file
  const [currentId, setCurrentId] = useState(null)
  const lastIndex = useRef(0)
  const idx = files.findIndex((f) => f.id === currentId)
  const current = idx >= 0 ? files[idx] : null

  // Keep a valid selection: after the current file leaves the queue, land on the neighbour.
  useEffect(() => {
    if (!files.length) { setCurrentId(null); return }
    if (!files.some((f) => f.id === currentId)) {
      setCurrentId(files[Math.min(lastIndex.current, files.length - 1)].id)
    }
  }, [files, currentId])
  useEffect(() => { if (idx >= 0) lastIndex.current = idx }, [idx])

  useEffect(() => {
    if (idx >= 0 && idx >= files.length - 5 && query.hasNextPage && !query.isFetching && !query.isError) {
      query.fetchNextPage({ cancelRefetch: false })
    }
  }, [idx, files.length, query.hasNextPage, query.isFetching, query.isError, query.fetchNextPage])

  const go = useCallback((delta) => {
    if (!files.length) return
    const i = idx < 0 ? 0 : Math.max(0, Math.min(files.length - 1, idx + delta))
    setCurrentId(files[i].id)
  }, [files, idx])

  // ----- Actions
  const [moving, setMoving] = useState(false)
  const [quickTag, setQuickTag] = useState(false)
  const [saveState, setSaveState] = useState('idle')
  const toggleRef = useRef(null)
  const controllerRef = useRef(null)
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: getSettings, staleTime: 60_000 })
  const momentsOn = settings?.moments_enabled === 'true' || settings?.moments_enabled === true
  const { data: pendingProposals } = useQuery({ queryKey: ['pending-proposals'], queryFn: getPendingProposals, enabled: momentsOn, staleTime: 15_000 })
  const lastReviewed = useRef(null)

  const acceptRef = useRef(null)
  const flushRef = useRef(null)
  const confirming = useRef(false)

  const confirm = useCallback(async () => {
    if (!current || confirming.current) return
    confirming.current = true
    const nextId = (files[idx + 1] ?? files[idx - 1])?.id ?? null
    const { id, filename } = current
    try {
      await flushRef.current?.() // a tag toggled a moment ago must be saved before AI tags are added to it
      const accept = acceptRef.current
      let before, after
      const ok = accept
        ? await bulk.run(
            'Suggestions accepted',
            async () => {
              before = (await getFile(id)).tags.map((t) => t.id)
              after = (await accept()).file
              await patchFile(id, { mark_reviewed: true })
            },
            () => patchFile(id, { needs_tagging: true, tag_ids: before, ...(after.filename !== filename && { filename }) }),
          )
        : await bulk.markReviewed([current])
      if (ok) {
        lastReviewed.current = id
        setCurrentId(nextId)
      }
    } finally { confirming.current = false }
  }, [current, files, idx, bulk])

  const undo = useCallback(async () => {
    if (await bulk.undoLast()) {
      // Wait for the queue to include the restored file before selecting it.
      await qc.invalidateQueries({ queryKey: ['files'] })
      if (lastReviewed.current != null) setCurrentId(lastReviewed.current)
    }
  }, [bulk, qc])

  const nonSystemTags = useMemo(() => groups.filter((g) => !g.is_system).flatMap((g) => g.tags), [groups])
  const hotkeys = useMemo(() => new Map(nonSystemTags.slice(0, 9).map((t, i) => [t.id, String(i + 1)])), [nonSystemTags])

  useHotkeys({
    j: () => go(1), k: () => go(-1),
    e: confirm, a: confirm,
    s: () => go(1),
    z: undo,
    t: () => current && setQuickTag(true),
    m: () => current && setMoving(true),
    ...Object.fromEntries(nonSystemTags.slice(0, 9).map((tag, i) => [String(i + 1), () => current && toggleRef.current?.(tag.id)])),
  }, { repeat: ['j', 'k'] })

  const selectedTagIds = useMemo(() => new Set((current?.tags ?? []).map((t) => t.id)), [current])
  const onSaved = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['files'] })
    qc.invalidateQueries({ queryKey: ['counts'] })
  }, [qc])

  const folders = folderData?.folders ?? []
  const folderLabel = !current || current.folder_id == null ? 'Unfiled' : folderPath(folders, current.folder_id).join(' / ')

  // ----- Render
  const filterBar = (
    <ToggleGroup
      value={[filter]}
      onValueChange={(v) => v[0] && setFilter(v[0])}
      variant="outline"
      spacing={0}
      aria-label="Filter the files to review"
    >
      {FILTERS.map((f) => (
        <ToggleGroupItem key={f.value} value={f.value} size="sm">
          {f.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )

  if (query.isError) return (
    <div className="space-y-4 p-4">
      {filterBar}
      <LoadError title="Could not load the files to review" error={query.error} retry={query.isFetchNextPageError ? query.fetchNextPage : query.refetch} />
    </div>
  )

  if (!query.isLoading && files.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex px-4 pt-3">{filterBar}</div>
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon"><RiInboxLine /></EmptyMedia>
            <EmptyTitle>{filter === 'all' ? 'All caught up' : 'Nothing in this view'}</EmptyTitle>
            <EmptyDescription>
              {filter === 'all'
                ? 'New videos show up here until you confirm their tags.'
                : 'No files match this filter. Try All.'}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row justify-center">
            <Button variant="outline" render={<Link to="/add-media" />}>Add media</Button>
            <Button render={<Link to="/library" />}>Open library</Button>
          </EmptyContent>
        </Empty>
      </div>
    )
  }

  const queue = (
    <QueueList
      files={files}
      currentId={currentId}
      onSelect={(id) => { setCurrentId(id); setQueueOpen(false) }}
      loading={query.isLoading}
      hasMore={!!query.hasNextPage}
      loadingMore={query.isFetchingNextPage}
      onLoadMore={query.fetchNextPage}
    />
  )
  const isVideo = current?.file_type === 'video'

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <p className="text-xs text-muted-foreground" aria-live="polite">{query.isLoading ? 'Loading…' : `${total} to review`}</p>
        {momentsOn && pendingProposals?.files?.length > 0 && (
          <Badge variant="outline" className="gap-1" title="Videos with suggested moments"><RiSparklingLine className="size-3 text-primary" />{pendingProposals.files.length} with suggested moments</Badge>
        )}
        <Sheet open={queueOpen} onOpenChange={setQueueOpen}>
          <SheetTrigger render={<Button variant="outline" className="ml-auto lg:hidden" />}>Queue</SheetTrigger>
          <SheetContent side="left">
            <SheetHeader><SheetTitle>Review queue</SheetTitle></SheetHeader>
            <ScrollArea className="min-h-0 flex-1">{queue}</ScrollArea>
          </SheetContent>
        </Sheet>
        <div className="max-w-full overflow-x-auto lg:ml-auto">{filterBar}</div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(23rem,3fr)_minmax(12rem,2fr)] xl:grid-rows-1 lg:grid-cols-[17rem_minmax(0,1fr)] xl:grid-cols-[17rem_minmax(0,1fr)_21rem]">
        {/* Queue (desktop) */}
        <aside className="hidden min-h-0 border-r lg:block" aria-label="Queue">
          <ScrollArea className="h-full">
            {queue}
          </ScrollArea>
        </aside>

        {/* Preview + actions */}
        <section className="flex min-h-0 flex-col" aria-label="Preview">
          {!current ? (
            <div className="p-4"><Skeleton className="aspect-video w-full" /></div>
          ) : (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2">
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-medium" title={current.filename}>{current.filename}</h2>
                  <p className="text-xs text-muted-foreground">
                    {idx + 1} of {files.length}{query.hasNextPage ? '+' : ''}
                    {(loginOn || current.uploader) && uploaderLabel(current) && <> · added by {uploaderLabel(current)}</>}
                    {current.agent_reviewed_at && <> · <RiSparklingLine className="-mt-0.5 inline size-3 text-primary" /> reviewed by AI</>}
                  </p>
                </div>
                <div className="flex items-center gap-1 lg:hidden">
                  <Button variant="outline" size="icon" onClick={() => go(-1)} disabled={idx <= 0} aria-label="Previous file"><RiArrowUpSLine /></Button>
                  <Button variant="outline" size="icon" onClick={() => go(1)} disabled={idx >= files.length - 1} aria-label="Next file"><RiArrowDownSLine /></Button>
                </div>
              </div>

              <div className="min-h-0 flex-1 px-4 pb-2">
                {isVideo ? (
                  <VideoPlayer file={current} autoPlay reservedKeys={RESERVED} controllerRef={controllerRef} />
                ) : (
                  <div className="flex size-full items-center justify-center overflow-hidden rounded-xl bg-muted">
                    {thumbnailUrl(current) ? (
                      <img src={streamUrl(current.id)} alt={current.filename} className="max-h-full max-w-full object-contain" />
                    ) : <RiImageLine className="size-8 text-muted-foreground" />}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2 border-t px-4 py-2.5">
                <Button onClick={confirm}>
                  <RiCheckDoubleLine data-icon="inline-start" /> {current.ai_waiting ? 'Accept' : current.agent_reviewed_at ? 'Confirm' : 'Mark reviewed'} <Kbd className="max-md:hidden ml-1 bg-primary-foreground/10 text-primary-foreground">E</Kbd>
                </Button>
                <Button variant="outline" onClick={() => go(1)} disabled={idx >= files.length - 1}>
                  <RiSkipForwardLine data-icon="inline-start" /> Skip <Kbd className="max-md:hidden ml-1">S</Kbd>
                </Button>
                <Button variant="outline" onClick={() => setMoving(true)}>
                  <RiFolderTransferLine data-icon="inline-start" /> Move <Kbd className="max-md:hidden ml-1">M</Kbd>
                </Button>
                {isVideo && (
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button variant="outline" size="icon" aria-label="More actions" />}><RiMoreLine /></DropdownMenuTrigger>
                    <DropdownMenuContent align="start"><AiMenuItems file={current} /></DropdownMenuContent>
                  </DropdownMenu>
                )}
                <Button variant="ghost" onClick={undo}><RiArrowGoBackLine data-icon="inline-start" /> Undo <Kbd className="max-md:hidden ml-1">Z</Kbd></Button>
                <span className="ml-auto flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <RiFolderLine className="size-3.5 shrink-0" /><span className="truncate">{folderLabel}</span>
                </span>
              </div>
            </>
          )}
        </section>

        {/* Tags + notes */}
        <aside className="min-h-0 border-t lg:col-span-2 lg:border-l-0 xl:col-span-1 xl:border-l xl:border-t-0" aria-label="Tags and notes">
          <ScrollArea className="h-full">
            {current && (
              <div className="space-y-5 p-4">
                {isVideo && <AiSuggestions file={current} acceptRef={acceptRef} />}
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Tags</h2>
                    <SaveIndicator state={saveState} />
                  </div>
                  <TagEditor
                    file={current}
                    onSaved={onSaved}
                    onSaveStateChange={setSaveState}
                    hotkeys={hotkeys}
                    toggleRef={toggleRef}
                    flushRef={flushRef}
                    showNewCategory={false}
                  />
                </div>
                {momentsOn && isVideo && (
                  <SuggestionsPanel key={current.id} file={current} onAudition={(m) => controllerRef.current?.playRange(m.start_ms, m.end_ms)} />
                )}
                <div>
                  <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Notes</h2>
                  <div className="h-36"><NotesEditor file={current} onSaved={onSaved} /></div>
                </div>
                <p className="text-xs text-muted-foreground max-md:hidden">
                  <Kbd>?</Kbd> for shortcuts
                </p>
              </div>
            )}
          </ScrollArea>
        </aside>
      </div>

      <MoveToFolderDialog
        open={moving}
        onOpenChange={setMoving}
        title="Move to folder"
        onSelect={(fid, f) => current && bulk.moveToFolder([current], fid, f?.name)}
      />
      <QuickTagDialog
        open={quickTag}
        onOpenChange={setQuickTag}
        groups={groups}
        selectedIds={selectedTagIds}
        onToggle={(id) => toggleRef.current?.(id)}
      />
    </div>
  )
}
