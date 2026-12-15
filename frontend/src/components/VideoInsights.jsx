import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { similarVideos, thumbnailUrl } from '@/api/client.js'
import { Button } from '@/components/ui/button.jsx'

export default function VideoInsights({ file }) {
  const [mode, setMode] = useState(null)
  const { data, error, isFetching } = useQuery({
    queryKey: ['similar', file.id, mode],
    enabled: !!mode,
    queryFn: () => similarVideos(file.id, mode),
    refetchInterval: (q) => (q.state.data?.pending && !q.state.error ? 400 : false),
    retry: false,
  })
  const scored = file.tags?.filter((t) => t.confidence != null) || []
  return (
    <section className="mb-4 space-y-3 border-b pb-4 text-xs">
      {file.ai_description && (
        <div>
          <h3 className="mb-1 font-semibold">AI description</h3>
          <p className="leading-relaxed [overflow-wrap:anywhere]">{file.ai_description}</p>
        </div>
      )}
      {!!scored.length && (
        <details>
          <summary className="cursor-pointer font-medium">Tag confidence</summary>
          {scored.map((t) => (
            <p key={t.id} className="mt-1 flex justify-between gap-2">
              <span>
                {t.category_name} / {t.name}
              </span>
              <span>{Math.round(t.confidence * 100)}%</span>
            </p>
          ))}
        </details>
      )}
      <h3 className="font-semibold">Similar videos</h3>
      <div className="flex flex-wrap gap-1">
        {['look', 'motion'].map((m) => (
          <Button
            key={m}
            variant={mode === m ? 'secondary' : 'outline'}
            aria-pressed={mode === m}
            onClick={() => setMode(mode === m ? null : m)}
          >
            {m === 'look' ? 'Color & layout' : 'Motion'}
          </Button>
        ))}
      </div>
      {mode && (
        <p className="text-muted-foreground" role="status">
          {error?.message ||
            (!data && isFetching
              ? 'Comparing videos locally…'
              : data?.pending
                ? 'Analyzed ' + (data.total - data.pending) + ' of ' + data.total + ' videos…'
                : (mode === 'look' ? 'Closest palettes and composition' : 'Closest movement intensity and location') +
                  (data?.skipped ? ' · ' + data.skipped + ' unavailable' : ''))}
        </p>
      )}
      {data && !data.pending && !data.matches.length && <p>No other videos to compare.</p>}
      {data?.matches.map((m) => (
        <Link key={m.id} to={'/player/' + m.id} className="flex items-center gap-2 hover:underline">
          {thumbnailUrl(m) && <img className="h-10 w-16 rounded object-cover" src={thumbnailUrl(m)} alt="" />}
          <span className="line-clamp-2 break-all">{m.filename}</span>
        </Link>
      ))}
    </section>
  )
}
