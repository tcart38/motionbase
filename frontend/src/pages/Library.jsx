import LibraryHeader from '@/components/library/LibraryHeader.jsx'
import LibraryEmpty from '@/components/library/LibraryEmpty.jsx'
import { useLibraryFilters } from '@/hooks/useLibraryFilters.js'
import { useLibrarySelection } from '@/hooks/useLibrarySelection.js'
import { useReturnScroll } from '@/hooks/useReturnScroll.js'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Spinner } from '@/components/ui/spinner.jsx'
import {
  Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle,
} from '@/components/ui/empty.jsx'
import ConfirmAction from '@/components/ConfirmAction.jsx'
import MediaCard from '@/components/library/MediaCard.jsx'
import MoveToFolderDialog from '@/components/library/MoveToFolderDialog.jsx'
import MomentResults, { useMomentSearch } from '@/components/library/MomentResults.jsx'
import { TagPicker } from '@/components/player/MomentsPanel.jsx'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group.jsx'
import LibraryToolbar, { GRID_SIZES } from '@/components/library/LibraryToolbar.jsx'
import FilterBar from '@/components/library/FilterBar.jsx'
import BulkBar from '@/components/library/BulkBar.jsx'
import GroupDialog from '@/components/library/GroupDialog.jsx'
import PlayerDialog from '@/components/library/PlayerDialog.jsx'
import { getFiles, getDurationRange, getUserDirectory, bulkUpdateFiles } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'
import { useTaxonomy } from '@/hooks/useTaxonomy.js'
import { useFolders } from '@/hooks/useFolders.js'
import { useBulkActions } from '@/hooks/useBulkActions.js'
import { useAiActions } from '@/hooks/useAi.js'
import { useFileCounts } from '@/hooks/useInboxCount.js'
import { setDragFiles } from '@/lib/dnd.js'
import { folderPath } from '@/lib/folders.js'

const PAGE_SIZE = 100

export default function Library() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { groups, tags } = useTaxonomy()
  const { data: folderData } = useFolders()
  const { data: counts } = useFileCounts()
  const bulk = useBulkActions({ groups: true })
  const {
    searchParams, updateParams, selectedTags, sort, order, search, favorites, untagged, ai, uploader, durationMin, durationMax, folder, subfolders,
    momentView, momentTagIds, gridSize, searchInput, setSearchInput, queryParams,
    toggleTag, toggleFlag, clearFilters, filterCount, filtersActive, momentsOn,
  } = useLibraryFilters()
  const { enabled: loginOn, user: me, isAdmin } = useAuth()

  const aiActions = useAiActions()
  const [askAi, setAskAi] = useState(null)
  const tagFiltered = () => {
    // Drop page ordering and group collapsing. The server snapshots every matching clip.
    const { tags, search, favorites, untagged, source, uploader, folder, subfolders } = queryParams
    const filters = { tags, search, favorites, untagged, source, uploader, folder, subfolders,
      durationMin: queryParams.duration_min, durationMax: queryParams.duration_max }
    setAskAi({
      title: 'Tag these videos with AI?',
      description: 'Every video in this view that AI has not looked at yet goes to the AI you set up, which may cost money.',
      confirmLabel: 'Tag them', variant: 'default',
      onConfirm: () => aiActions.tag({ filters }),
    })
  }

  const query = useInfiniteQuery({
    queryKey: ['files', 'library', queryParams],
    queryFn: ({ pageParam }) => getFiles({ ...queryParams, keyset: '1', cursor: pageParam, limit: PAGE_SIZE }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !momentView,
  })
  const files = useMemo(() => {
    const seen = new Set()
    return (query.data?.pages ?? []).flatMap((p) => p.files).filter((f) => !seen.has(f.id) && seen.add(f.id))
  }, [query.data])
  const total = query.data?.pages[0]?.total ?? 0

  // People to offer in "Uploaded by": everyone with an account (disabled ones too, they may have uploaded files).
  const { data: durationBounds } = useQuery({ queryKey: ['duration-range'], queryFn: getDurationRange, staleTime: 60_000 })
  const { data: userData } = useQuery({ queryKey: ['user-directory'], queryFn: getUserDirectory, enabled: loginOn, staleTime: 60_000 })
  const seenUploaders = useRef(new Map())
  for (const f of files) if (f.uploader) seenUploaders.current.set(f.uploader.id, f.uploader)
  if (me) seenUploaders.current.set(me.id, me)
  const uploaderOptions = (loginOn && userData ? userData.users : [...seenUploaders.current.values()])
    .slice().sort((a, b) => String(a.display_name).localeCompare(String(b.display_name)))

  // ----- Scrolling: infinite load + restore position after coming back from the player
  const scrollRef = useRef(null)
  const sentinelRef = useRef(null)
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query
  const momentParams = {
    q: search || undefined, moment_tags: momentTagIds.join(',') || undefined,
    tags: [...selectedTags].join(',') || undefined, favorites: favorites ? '1' : undefined, untagged: untagged ? '1' : undefined,
    source: ai ? 'agent' : undefined, uploader: uploader || undefined, duration_min: durationMin || undefined, duration_max: durationMax || undefined,
    folder: folder || undefined, subfolders: folder && folder !== 'none' ? (subfolders ? '1' : '0') : undefined,
  }
  const momentQuery = useMomentSearch(momentParams, momentView)
  useReturnScroll(scrollRef, { view: searchParams.toString(), moments: momentView, query: momentView ? momentQuery : query })

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(
      (entries) => { if (entries[0].isIntersecting && !isFetchingNextPage) fetchNextPage() },
      { root: scrollRef.current, rootMargin: '600px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, files.length])

  const { filesRef, setSelecting, selectedIds, setSelectedIds, selectMode, selectedFiles, selectedRef, handleSelect, clearSelection } = useLibrarySelection(files, queryParams)

  // ----- Card actions
  const [playing, setPlaying] = useState(null)
  const [moveTarget, setMoveTarget] = useState(null) // array of file objects
  const [groupDialog, setGroupDialog] = useState(null) // { mode: 'create', files } | { mode: 'rename', file }

  const handleFavorite = useCallback(async (file) => {
    try {
      // a group card favorites every clip of the group
      await bulkUpdateFiles({ file_ids: [file.id], is_favorite: !file.is_favorite, expand_groups: true })
      qc.invalidateQueries({ queryKey: ['files'] })
    } catch (err) { toast.error(err.message) }
  }, [qc])

  const handleDragStart = useCallback((e, file) => {
    const sel = selectedRef.current
    const list = sel.has(file.id) && sel.size > 1 ? filesRef.current.filter((f) => sel.has(f.id)) : [file]
    setDragFiles(e, list)
  }, [])

  const handleMoveOne = useCallback((file) => setMoveTarget([file]), [])
  const handleDeleteOne = useCallback((file) => { setSelectedIds((s) => { const n = new Set(s); n.delete(file.id); return n }); return bulk.deleteFiles([file]) }, [bulk])
  const handleMarkReviewedOne = useCallback((file) => bulk.markReviewed([file]), [bulk])

  const handleRenameGroup = useCallback((file) => setGroupDialog({ mode: 'rename', file }), [])
  const handleUngroupOne = useCallback((file) => bulk.ungroupFiles([file]), [bulk])

  const handleRandom = () => {
    if (!files.length) return
    navigate(`/player/${files[Math.floor(Math.random() * files.length)].id}?${searchParams.toString()}`)
  }

  const folders = folderData?.folders ?? []
  const folderParts = folder && folder !== 'none' ? folderPath(folders, Number(folder)) : []
  const folderName = folder === 'none' ? 'Unfiled' : folderParts[folderParts.length - 1]
  const title = folderName || 'Library'
  const gridCols = GRID_SIZES[gridSize].cols

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-3 px-4 pb-3 pt-4">
        <LibraryHeader
          title={title}
          folder={folder}
          folderParts={folderParts}
          loading={query.isLoading}
          total={total}
          subfolders={subfolders}
          onSubfolders={(v) => updateParams((p) => (v ? p.delete('subfolders') : p.set('subfolders', '0')))}
          showAiTag={isAdmin && !momentView && (filtersActive || !!folder)}
          aiTagDisabled={!total || searchInput !== search}
          onAiTag={tagFiltered}
        />

        <LibraryToolbar
          filterCount={filterCount}
          filters={
            <FilterBar
              groups={groups}
              tags={tags}
              filters={{ tags: selectedTags, favorites, untagged, ai, uploader, durationMin, durationMax }}
              durationBounds={durationBounds}
              onSetDuration={(lo, hi) => updateParams((p) => { lo ? p.set('duration_min', lo) : p.delete('duration_min'); hi ? p.set('duration_max', hi) : p.delete('duration_max') })}
              onToggleTag={toggleTag}
              onToggleFlag={toggleFlag}
              onClear={clearFilters}
              uploaderOptions={uploaderOptions}
              onSetUploader={loginOn ? (v) => updateParams((p) => (v ? p.set('uploader', v) : p.delete('uploader'))) : undefined}
            />
          }
          searchInput={searchInput}
          onSearchInput={setSearchInput}
          sort={sort}
          order={order}
          onSort={(v) => updateParams((p) => { p.set('sort', v); if (v === 'uploader') p.set('order', 'asc') })}
          onOrder={() => updateParams((p) => p.set('order', order === 'desc' ? 'asc' : 'desc'))}
          gridSize={gridSize}
          onGridSize={(i) => { try { localStorage.setItem('gridSize', String(i)) } catch { /* ignore */ } updateParams((p) => p.set('grid', String(i))) }}
          selecting={selectMode}
          onToggleSelect={(on) => { setSelecting(on); if (!on) { setSelectedIds(new Set()) } }}
          onRandom={handleRandom}
          canRandom={files.length > 0}
        />

        {momentsOn && (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="What to search">
            <ToggleGroup value={[momentView ? 'moments' : 'files']} onValueChange={(v) => { const pick = v[0]; if (pick) updateParams((p) => (pick === 'moments' ? p.set('mview', 'moments') : p.delete('mview'))) }} variant="outline" size="sm">
              <ToggleGroupItem value="files" aria-label="Files">Files</ToggleGroupItem>
              <ToggleGroupItem value="moments" aria-label="Moments">Moments</ToggleGroupItem>
            </ToggleGroup>
            {momentView && (
              <>
                <TagPicker value={momentTagIds} onChange={(ids) => updateParams((p) => (ids.length ? p.set('mtags', ids.join(',')) : p.delete('mtags')))} />
                <span className="text-xs text-muted-foreground">Words and tags must be on the same moment. Tags chosen in the filters above are whole-clip tags.</span>
              </>
            )}
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4"
      >
        {momentView ? (
          <MomentResults libraryQuery={searchParams.toString()} params={momentParams} query={momentQuery} />
        ) : query.isLoading ? (
          <div className={`grid ${gridCols} gap-3 pb-4`} aria-busy="true">
            {Array.from({ length: 12 }).map((_, i) => <Skeleton key={i} className="aspect-[4/3] rounded-xl" />)}
          </div>
        ) : query.isError ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Could not load the library</EmptyTitle>
              <EmptyDescription>{query.error.message}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent><Button onClick={() => query.refetch()}>Try again</Button></EmptyContent>
          </Empty>
        ) : files.length === 0 ? (
          <LibraryEmpty
            filtersActive={filtersActive}
            folder={folder}
            libraryEmpty={counts?.total === 0}
            onClear={clearFilters}
          />
        ) : (
          <div>
            <div className={`grid ${gridCols} gap-3 pb-4`} style={{ '--card-h': GRID_SIZES[gridSize].card }}>
              {files.map((file) => (
                <MediaCard
                  key={file.id}
                  file={file}
                  selectMode={selectMode}
                  selected={selectedIds.has(file.id)}
                  onSelect={handleSelect}
                  onFavoriteToggle={handleFavorite}
                  onPlay={setPlaying}
                  onDragStartFiles={handleDragStart}
                  onMove={handleMoveOne}
                  onMarkReviewed={handleMarkReviewedOne}
                  onDelete={handleDeleteOne}
                  onRenameGroup={handleRenameGroup}
                  onUngroup={handleUngroupOne}
                />
              ))}
            </div>
            <div ref={sentinelRef} className="flex h-10 items-center justify-center pb-4 text-xs text-muted-foreground">
              {isFetchingNextPage ? <Spinner /> : hasNextPage ? null : files.length > PAGE_SIZE ? 'End of library' : null}
            </div>
          </div>
        )}

        {selectedIds.size > 0 && (
          <BulkBar
            files={selectedFiles}
            total={files.length}
            groups={groups}
            onClear={clearSelection}
            onAiTag={isAdmin ? () => aiActions.tag({ file_ids: selectedFiles.map((f) => f.id) }) : undefined}
            onSelectAll={() => setSelectedIds(new Set(files.map((f) => f.id)))}
            onAddTag={bulk.addTag}
            onRemoveTag={bulk.removeTag}
            onMove={() => setMoveTarget(selectedFiles)}
            onFavorite={(v) => bulk.setFavorite(selectedFiles, v)}
            onMarkReviewed={async () => { if (await bulk.markReviewed(selectedFiles)) clearSelection() }}
            onDelete={async () => { if (await bulk.deleteFiles(selectedFiles)) clearSelection() }}
            onGroup={() => setGroupDialog({ mode: 'create', files: selectedFiles })}
            onUngroup={async () => { if (await bulk.ungroupFiles(selectedFiles)) clearSelection() }}
          />
        )}
      </div>

      <MoveToFolderDialog
        open={!!moveTarget}
        onOpenChange={(o) => !o && setMoveTarget(null)}
        title={`Move ${moveTarget?.length ?? 0} ${moveTarget?.length === 1 ? 'file' : 'files'}`}
        onSelect={async (id, f) => {
          const ok = await bulk.moveToFolder(moveTarget, id, f?.name)
          if (ok && moveTarget.length > 1) clearSelection()
        }}
      />
      <GroupDialog
        open={!!groupDialog}
        onOpenChange={(o) => !o && setGroupDialog(null)}
        mode={groupDialog?.mode}
        initialTitle={groupDialog?.mode === 'rename' ? groupDialog.file.group_title ?? '' : ''}
        count={groupDialog?.files?.length}
        onSubmit={async (t) => {
          if (groupDialog.mode === 'rename') {
            const f = groupDialog.file
            if (t !== f.group_title) await bulk.renameGroup(f.group_id, f.group_title, t)
          } else if (await bulk.groupFiles(groupDialog.files, t)) clearSelection()
        }}
      />
      <ConfirmAction request={askAi} onClose={() => setAskAi(null)} />
      <PlayerDialog file={playing} onOpenChange={(o) => !o && setPlaying(null)} />
    </div>
  )
}
