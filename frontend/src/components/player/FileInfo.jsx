import React from 'react'
import { RiFolderLine } from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { useAuth } from '@/context/AuthContext.jsx'
import { sourceLabel } from '@/lib/people.js'

function formatBytes(bytes) {
  if (!bytes) return null
  const units = ['B', 'KB', 'MB', 'GB']
  let val = bytes
  let i = 0
  while (val >= 1024 && i < units.length - 1) { val /= 1024; i++ }
  return `${val.toFixed(i === 0 || val >= 10 ? 0 : 1)} ${units[i]}`
}

export default function InfoList({ file, folderLabel, onMove, groupSection }) {
  const { enabled } = useAuth()
  const rows = [
    ['Type', file.file_type],
    ['Dimensions', file.width ? `${file.width}×${file.height}` : '—'],
    ['Duration', file.duration ? `${file.duration.toFixed(2)}s` : '—'],
    ['Size', formatBytes(file.file_size) ?? '—'],
    ['Frame rate', file.fps ? `${Math.round(file.fps * 100) / 100} fps` : '—'],
    ['Aspect ratio', file.aspect_ratio ?? '—'],
    ['Added', file.date_added ? new Date(file.date_added.replace(' ', 'T') + 'Z').toLocaleDateString() : '—'],
  ]
  const uploadedBy = file.uploader
    ? file.uploader.display_name
    : file.upload_source ? sourceLabel(file.upload_source) : 'Unknown (before accounts)'
  if (enabled || file.uploader || file.upload_source) rows.push(['Uploaded by', uploadedBy])
  const reviewed = file.reviewed_at
    ? `Reviewed${file.reviewed_by && file.reviewed_by !== 'user' ? ` (${file.reviewed_by})` : ''}`
    : file.agent_reviewed_at ? 'Reviewed by AI, awaiting your confirmation' : 'Not reviewed yet'
  const link = /^https?:\/\//i.test(file.source_url ?? '') ? file.source_url : null
  return (
    <div className="space-y-3">
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
      {rows.map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="text-muted-foreground">{k}</dt>
          <dd className={k === 'Uploaded by' ? undefined : 'font-mono'}>{v}</dd>
        </React.Fragment>
      ))}
      <dt className="text-muted-foreground">Folder</dt>
      <dd className="flex items-center gap-1.5">
        <RiFolderLine className="size-3.5 text-muted-foreground" />
        <span className="min-w-0 truncate">{folderLabel}</span>
        <Button variant="ghost" size="xs" onClick={onMove}>Change</Button>
      </dd>
      <dt className="text-muted-foreground">Review</dt>
      <dd>{reviewed}</dd>
      {link && (
        <>
          <dt className="text-muted-foreground">Source URL</dt>
          <dd className="[overflow-wrap:anywhere]">
            <a className="underline" href={link} target="_blank" rel="noreferrer">{link}</a>
          </dd>
        </>
      )}
      {file.uploader_name && (
        <>
          <dt className="text-muted-foreground">Author</dt>
          <dd className="[overflow-wrap:anywhere]">{file.uploader_name}</dd>
        </>
      )}
      {file.source_posted_at && (
        <>
          <dt className="text-muted-foreground">Posted</dt>
          <dd className="font-mono">{file.source_posted_at}</dd>
        </>
      )}
      {groupSection}
    </dl>
    {file.description && (
      <details key={file.id} className="text-xs">
        <summary className="cursor-pointer font-medium">Post description</summary>
        <p className="mt-2 whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{file.description}</p>
      </details>
    )}
    </div>
  )
}
