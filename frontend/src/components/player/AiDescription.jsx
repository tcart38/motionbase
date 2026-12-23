import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { RiErrorWarningLine } from '@remixicon/react'
import { cn } from '@/lib/utils.js'
import { useFileAi } from '@/hooks/useAi.js'

/** What the video shows, in the AI's words, or why it could not be tagged. */
export default function AiDescription({ file }) {
  const qc = useQueryClient()
  const { data } = useFileAi(file)
  const [open, setOpen] = useState(false)
  const last = useRef(null)
  // Tags, name and description arrive when tagging ends.
  useEffect(() => {
    if (['waiting', 'tagging'].includes(last.current) && !['waiting', 'tagging'].includes(data?.status))
      for (const key of ['file', 'files', 'counts', 'moments', 'proposals', 'tags']) qc.invalidateQueries({ queryKey: [key] })
    last.current = data?.status
  }, [data?.status, qc])

  if (data?.status === 'failed') return (
    <p className="flex gap-2 border-b px-4 py-2.5 text-xs">
      <RiErrorWarningLine className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <span className="[overflow-wrap:anywhere]">AI could not tag this. {data.reason.title}{data.reason.detail && `: ${data.reason.detail}`}</span>
    </p>
  )
  const text = file.ai_description
  if (!text) return null
  const long = text.length > 160
  return (
    <div className="border-b px-4 py-2.5 text-xs">
      <p className={cn('leading-relaxed [overflow-wrap:anywhere]', long && !open && 'line-clamp-2', open && 'max-h-48 overflow-y-auto')}>{text}</p>
      {long && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="mt-0.5 rounded-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
}
