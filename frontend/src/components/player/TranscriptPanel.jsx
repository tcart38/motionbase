import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RiBookmarkLine, RiFileCopyLine, RiRefreshLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Spinner } from '@/components/ui/spinner.jsx'
import { formatTime } from '@/components/player/VideoPlayer.jsx'
import { startTranscript } from '@/api/client.js'
import { copyText } from '@/lib/copy.js'
import { cn } from '@/lib/utils.js'

export const transcriptKey = (id) => ['file', String(id), 'transcript']

const EMPTY = {
  none: ['No transcript yet', 'MotionBase can write down what is said. It runs on your server.'],
  no_speech_detected: ['No words found', 'The sound was checked. Song lyrics are often missed.'],
  no_audio: ['This video has no sound', 'There is nothing to write down.'],
}

/** What is said, and when. Click a line to jump there; the line being spoken is highlighted. */
export default function TranscriptPanel({ fileId, data, controllerRef, onSave }) {
  const qc = useQueryClient()
  const [now, setNow] = useState(0)
  const activeRef = useRef(null)
  const start = useMutation({
    mutationFn: () => startTranscript(fileId),
    onSuccess: (r) => qc.setQueryData(transcriptKey(fileId), r),
    onError: (e) => toast.error(e.message),
  })
  const segments = data?.status === 'ok' ? data.segments : []
  useEffect(() => {
    if (!segments.length) return undefined
    const t = setInterval(() => setNow((controllerRef.current?.currentMs() ?? 0) / 1000), 250)
    return () => clearInterval(t)
  }, [segments.length, controllerRef])
  const active = segments.findIndex((s) => now >= s.start && now < s.end)
  useEffect(() => { activeRef.current?.scrollIntoView({ block: 'nearest' }) }, [active])

  if (!data) return <div className="space-y-2 p-3" aria-label="Loading">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-8" />)}</div>
  if (data.status === 'running') return <p role="status" className="flex items-center gap-2 p-4 text-xs text-muted-foreground"><Spinner /> Listening to the video…</p>
  if (data.status !== 'ok') {
    const [title, text] = EMPTY[data.status] ?? ['Transcripts are not available', data.reason ?? 'Speech recognition is not set up on this server.']
    return (
      <Empty>
        <EmptyHeader><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{text}</EmptyDescription></EmptyHeader>
        {data.status === 'none' && <EmptyContent><Button disabled={start.isPending} onClick={() => start.mutate()}>Make a transcript</Button></EmptyContent>}
      </Empty>
    )
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-3 py-1.5">
        <Button size="sm" variant="ghost" onClick={() => copyText(segments.map((s) => `${formatTime(s.start)} ${s.text.trim()}`).join('\n')).then(() => toast.success('Transcript copied'), () => toast.error('Could not copy'))}>
          <RiFileCopyLine data-icon="inline-start" /> Copy
        </Button>
        <Button size="sm" variant="ghost" disabled={start.isPending} onClick={() => start.mutate()}><RiRefreshLine data-icon="inline-start" /> Redo</Button>
      </div>
      <ol className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {segments.map((s, i) => (
          <li key={i} ref={i === active ? activeRef : undefined} className={cn('group flex items-start rounded-md', i === active ? 'bg-primary/10' : 'hover:bg-muted')}>
            <button
              type="button"
              aria-current={i === active || undefined}
              onClick={() => controllerRef.current?.seekMs(s.start * 1000)}
              className="flex min-w-0 flex-1 gap-3 rounded-md px-2 py-1.5 text-left text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="w-9 shrink-0 text-right tabular-nums text-muted-foreground">{formatTime(s.start)}</span>
              <span className="min-w-0 [overflow-wrap:anywhere]">{s.text}</span>
            </button>
            {onSave && (
              <Button size="icon-sm" variant="ghost" className="mt-0.5 shrink-0 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100" aria-label={`Save as moment: ${s.text}`} title="Save as moment" onClick={() => onSave(s)}>
                <RiBookmarkLine />
              </Button>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}
