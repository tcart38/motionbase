import PlayerHeader from '@/components/player/PlayerHeader.jsx'
import InfoList from '@/components/player/FileInfo.jsx'
import { GroupStrip, GroupInfo, clipsOf } from '@/components/player/GroupPanels.jsx'
import VideoInsights from '@/components/player/VideoInsights.jsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  RiArrowRightLine, RiCloseLine, RiImageLine, RiCheckDoubleLine, RiFolderTransferLine,
} from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Kbd } from '@/components/ui/kbd.jsx'
import { Badge } from '@/components/ui/badge.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.jsx'
import { ScrollArea } from '@/components/ui/scroll-area.jsx'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable.jsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty.jsx'
import { useDefaultLayout } from 'react-resizable-panels'
import VideoPlayer from '@/components/player/VideoPlayer.jsx'
import TagEditor from '@/components/tags/TagEditor.jsx'
import NotesEditor, { SaveIndicator } from '@/components/player/NotesEditor.jsx'
import HistoryPanel from '@/components/player/HistoryPanel.jsx'
import TranscriptPanel from '@/components/player/TranscriptPanel.jsx'
import AiSuggestions from '@/components/review/AiSuggestions.jsx'
import AiDescription from '@/components/player/AiDescription.jsx'
import MomentsPanel from '@/components/player/MomentsPanel.jsx'
import { readRangeParams, withoutRange, formatMs } from '@/lib/moments.js'
import MoveToFolderDialog from '@/components/library/MoveToFolderDialog.jsx'
import { getNextFile, streamUrl, thumbnailUrl } from '@/api/client.js'
import { cn } from '@/lib/utils.js'
import { useFolders } from '@/hooks/useFolders.js'
import { usePlayerData } from '@/hooks/usePlayerData.js'
import { useBulkActions } from '@/hooks/useBulkActions.js'
import { useIsMobile } from '@/hooks/use-mobile.js'
import { folderPath } from '@/lib/folders.js'

export default function Player() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const isMobile = useIsMobile()
  const bulk = useBulkActions()
  const { file, isLoading, isError, momentsOn, momentData, transcript, scenes, suggestionCount, group, applyUpdate, groupActions } = usePlayerData(id)
  const { data: folderData } = useFolders()
  const [saveState, setSaveState] = useState('idle')
  const [tab, setTab] = useState('tags')
  const [moving, setMoving] = useState(false)
  const [nextLoading, setNextLoading] = useState(false)

  // Moments: a selection being marked, the form draft, and saved ranges drawn on the timeline.
  const controllerRef = useRef(null)
  const [selection, setSelection] = useState(null)
  const [draft, setDraft] = useState(null)
  // A range in the URL (?start_ms=&end_ms=) belongs to the clip it was made for: next / back / group links drop it.
  const linkRange = useMemo(() => readRangeParams(searchParams), [searchParams])
  const navParams = useMemo(() => withoutRange(searchParams), [searchParams])
  const layout = useDefaultLayout({ id: 'player-layout', storage: window.localStorage })

  const openItem = useCallback((fid) => navigate(`/player/${fid}?${navParams.toString()}`, { replace: true }), [navigate, navParams])
  useEffect(() => { setTab('tags'); setSelection(null); setDraft(null) }, [id])
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'M' || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable=true], [role=dialog]')) return
      e.preventDefault(); setMoving(true)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const playMoment = useCallback((m) => controllerRef.current?.playRange(m.start_ms, m.end_ms), [])
  const copyMomentLink = useCallback(async (m) => {
    // Library filters stay in the link; the temporary media URL never does.
    const url = new URL(`/player/${id}`, window.location.origin)
    for (const [k, v] of navParams) url.searchParams.set(k, v)
    url.searchParams.set('start_ms', String(m.start_ms)); url.searchParams.set('end_ms', String(m.end_ms))
    try { await navigator.clipboard.writeText(url.toString()); toast.success(`Link copied (${formatMs(m.start_ms)})`) } catch { toast.error('Could not copy the link') }
  }, [id, navParams])
  const saveSelection = useCallback(() => {
    if (selection?.start == null || selection?.end == null) return
    setDraft({ start_ms: selection.start, end_ms: selection.end }); setTab('moments')
  }, [selection])
  const momentProps = useMemo(() => (momentsOn ? {
    selection, onSelect: setSelection, onSave: saveSelection,
    startRange: linkRange,
  } : undefined), [momentsOn, selection, saveSelection, linkRange])

  // Rows under the seek bar: where the picture cuts, where people talk, and the saved moments.
  const lanes = useMemo(() => [
    { label: 'Scenes', cuts: scenes?.cuts },
    { label: 'Speech', ranges: transcript?.segments?.map((s) => ({ start: s.start * 1000, end: s.end * 1000, title: s.text })) },
    { label: 'Moments', ranges: momentsOn ? momentData?.moments?.filter((m) => m.review_state === 'accepted').map((m) => ({ start: m.start_ms, end: m.end_ms, title: m.title })) : null },
  ].filter((l) => l.cuts?.length || l.ranges?.length), [scenes, transcript, momentsOn, momentData])

  const goNext = useCallback(async () => {
    setNextLoading(true)
    try {
      const { nextId } = await getNextFile(id, { ...Object.fromEntries(searchParams), collapse: '1' })
      navigate(`/player/${nextId}?${navParams.toString()}`)
    } catch {
      toast.info('No other files in this view')
    } finally { setNextLoading(false) }
  }, [id, searchParams, navParams, navigate])

  // Move to Trash (soft delete, with Undo toast), then continue to the next file in this view.
  const deleteCurrent = useCallback(async () => {
    if (!file) return
    let nextId = null
    try { nextId = (await getNextFile(id, { ...Object.fromEntries(searchParams), collapse: '1' })).nextId } catch { /* Fall back to the Library. */ }
    const ok = await bulk.deleteFiles([file])
    if (!ok) return
    if (nextId && String(nextId) !== String(id)) navigate(`/player/${nextId}?${navParams.toString()}`, { replace: true })
    else navigate(`/library?${navParams.toString()}`, { replace: true })
  }, [file, id, searchParams, navParams, navigate, bulk])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Delete' || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable=true], [role=dialog]')) return
      e.preventDefault(); deleteCurrent()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [deleteCurrent])

  if (isLoading) {
    return (
      <div className="flex h-full flex-col gap-3 p-4">
        <Skeleton className="h-8 w-1/2" />
        <Skeleton className="aspect-video w-full max-w-3xl" />
      </div>
    )
  }

  if (isError || !file) {
    return (
      <Empty className="h-full">
        <EmptyHeader>
          <EmptyMedia variant="icon"><RiImageLine /></EmptyMedia>
          <EmptyTitle>File not found</EmptyTitle>
          <EmptyDescription>It may have been deleted or moved.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent><Button onClick={() => navigate('/library')}>Back to library</Button></EmptyContent>
      </Empty>
    )
  }

  const folders = folderData?.folders ?? []
  const folderLabel = file.folder_id == null ? 'Unfiled' : folderPath(folders, file.folder_id).join(' / ') || 'Unfiled'
  const aiTagged = file.tags?.some((t) => t.source === 'agent')

  const header = <PlayerHeader file={file} aiTagged={aiTagged} navParams={navParams} applyUpdate={applyUpdate} onDelete={deleteCurrent} />

  const media = file.file_type === 'video' ? (
    <VideoPlayer file={file} moments={momentProps} lanes={lanes} controllerRef={controllerRef} />
  ) : (
    <div className="flex size-full items-center justify-center overflow-hidden rounded-xl bg-muted">
      {thumbnailUrl(file) ? (
        <img src={streamUrl(file.id)} alt={file.filename} className="max-h-full max-w-full object-contain" />
      ) : (
        <div className="flex flex-col items-center gap-2 text-muted-foreground"><RiImageLine className="size-8" /><span className="text-xs">No preview</span></div>
      )}
    </div>
  )

  const mediaWithStrip = file.group_id != null && clipsOf(group).length > 1 ? (
    <div className="flex size-full min-h-0 flex-col gap-2">
      <div className="min-h-0 flex-1">{media}</div>
      <GroupStrip group={group} currentId={file.id} onOpen={openItem} />
    </div>
  ) : media

  const actions = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t px-4 py-2.5">
      {!file.reviewed_at && (
        <Button onClick={() => bulk.markReviewed([file])}>
          <RiCheckDoubleLine data-icon="inline-start" /> Mark reviewed
        </Button>
      )}
      <Button variant="outline" onClick={goNext} disabled={nextLoading}>
        Next <RiArrowRightLine data-icon="inline-end" />
      </Button>
      <Button variant="outline" className="min-w-0" onClick={() => setMoving(true)} aria-label={`Folder: ${folderLabel}. Change folder`}>
        <RiFolderTransferLine data-icon="inline-start" />
        Move
        <Kbd className="max-md:hidden">Shift+M</Kbd>
      </Button>
      <span className="ml-auto truncate text-xs text-muted-foreground">{folderLabel}</span>
      {file.folder_id != null && (
        <Button variant="ghost" size="icon-sm" aria-label="Remove from folder" title="Remove from folder (move to Unfiled)" onClick={() => bulk.moveToFolder([file], null, 'Unfiled')}>
          <RiCloseLine />
        </Button>
      )}
    </div>
  )

  const sidePanel = (
    <Tabs value={tab} onValueChange={setTab} className="h-full min-h-0 gap-0">
      {file.file_type === 'video' && <AiDescription key={file.id} file={file} />}
      <div className="flex items-center justify-between gap-2 overflow-x-auto border-b px-3 py-2">
        <TabsList>
          <TabsTrigger value="tags">Tags</TabsTrigger>
          {momentsOn && file.file_type === 'video' && <TabsTrigger value="moments">Moments{suggestionCount > 0 && <Badge className="ml-1 h-4 px-1" aria-label={`${suggestionCount} suggestions`}>{suggestionCount}</Badge>}</TabsTrigger>}
          {file.file_type === 'video' && <TabsTrigger value="transcript">Transcript</TabsTrigger>}
          <TabsTrigger value="notes">Notes</TabsTrigger>
          <TabsTrigger value="info">Info</TabsTrigger>
        </TabsList>
        {tab === 'tags' && <SaveIndicator state={saveState} />}
      </div>
      <TabsContent value="tags" className="min-h-0 flex-1">
        <ScrollArea className="h-full">
          <div className="space-y-4 p-3"><AiSuggestions file={file} onDone={applyUpdate} /><TagEditor appliedOnly file={file} onSaved={applyUpdate} onSaveStateChange={setSaveState} /></div>
        </ScrollArea>
      </TabsContent>
      {momentsOn && file.file_type === 'video' && (
        <TabsContent value="moments" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <MomentsPanel key={file.id} file={file} controllerRef={controllerRef} draft={draft} onDraftHandled={() => setDraft(null)} onPlay={playMoment} onCopyLink={copyMomentLink} />
          </ScrollArea>
        </TabsContent>
      )}
      {file.file_type === 'video' && (
        <TabsContent value="transcript" className="min-h-0 flex-1">
          <TranscriptPanel key={file.id} fileId={file.id} data={transcript} controllerRef={controllerRef}
            onSave={momentsOn ? (s) => { setDraft({ start_ms: Math.round(s.start * 1000), end_ms: Math.round(s.end * 1000), title: s.text.trim().slice(0, 200) }); setTab('moments') } : undefined} />
        </TabsContent>
      )}
      <TabsContent value="notes" className="min-h-0 flex-1 p-3"><NotesEditor file={file} onSaved={applyUpdate} /></TabsContent>
      <TabsContent value="info" className="min-h-0 flex-1">
        <ScrollArea className="h-full"><div className="p-3">{file.file_type === "video" && <VideoInsights key={file.id} file={file} />}<InfoList file={file} folderLabel={folderLabel} onMove={() => setMoving(true)}
          groupSection={file.group_id != null ? <GroupInfo file={file} group={group} onRename={groupActions.rename} onRemove={groupActions.remove} onUngroup={groupActions.ungroup} /> : null} />
          <h2 className="mt-5 border-t pt-4 text-xs font-semibold">History</h2>
          <HistoryPanel fileId={file.id} /></div></ScrollArea>
      </TabsContent>
    </Tabs>
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      {isMobile ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className={cn('w-full p-2', file.file_type === 'video' ? 'aspect-square' : 'aspect-video')}>{media}</div>
          {file.group_id != null && clipsOf(group).length > 1 && <div className="px-2"><GroupStrip group={group} currentId={file.id} onOpen={openItem} /></div>}
          {actions}
          <div className="h-[28rem]">{sidePanel}</div>
        </div>
      ) : (
        <ResizablePanelGroup
          orientation="horizontal"
          id="player-layout"
          defaultLayout={layout.defaultLayout}
          onLayoutChanged={layout.onLayoutChanged}
          className="min-h-0 flex-1"
        >
          <ResizablePanel id="main" minSize="40%">
            <div className="flex h-full flex-col">
              <div className="min-h-0 flex-1 p-3">{mediaWithStrip}</div>
              {actions}
            </div>
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel id="side" defaultSize="28%" minSize="20%" maxSize="50%">{sidePanel}</ResizablePanel>
        </ResizablePanelGroup>
      )}

      <MoveToFolderDialog
        open={moving}
        onOpenChange={setMoving}
        title="Move to folder"
        onSelect={(fid, f) => bulk.moveToFolder([file], fid, f?.name)}
      />
    </div>
  )
}
