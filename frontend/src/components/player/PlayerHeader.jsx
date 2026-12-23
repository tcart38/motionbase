import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  RiArrowLeftLine, RiCheckLine, RiCloseLine, RiDownloadLine, RiPencilLine, RiStarFill, RiStarLine, RiDeleteBinLine, RiSparklingLine, RiMoreLine, RiProhibitedLine,
} from '@remixicon/react'
import { toast } from 'sonner'
import PageHeader from '@/components/PageHeader.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Badge } from '@/components/ui/badge.jsx'
import { Spinner } from '@/components/ui/spinner.jsx'
import { Input } from '@/components/ui/input.jsx'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.jsx'
import AiMenuItems from '@/components/review/AiMenuItems.jsx'
import { useAiActions, useFileAi } from '@/hooks/useAi.js'
import { patchFile, downloadUrl } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'
import { cn } from '@/lib/utils.js'

/** Player page header: back link, rename, favorite, Tag with AI, file actions. */
export default function PlayerHeader({ file, aiTagged, navParams, applyUpdate, onDelete }) {
  const { isAdmin } = useAuth()
  const navigate = useNavigate()
  const ai = useAiActions()
  const { data: aiState } = useFileAi(file)
  const queued = ['waiting', 'tagging'].includes(aiState?.status)
  const [editingName, setEditingName] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [nameSaving, setNameSaving] = useState(false)
  const [nameError, setNameError] = useState(null)
  const ext = file?.filename.includes('.') ? file.filename.slice(file.filename.lastIndexOf('.')) : ''
  const baseName = file ? (ext ? file.filename.slice(0, -ext.length) : file.filename) : ''

  const startEditName = () => { setDraftName(baseName); setNameError(null); setEditingName(true) }
  const cancelEditName = () => { setEditingName(false); setNameError(null) }
  const saveEditName = async () => {
    const trimmed = draftName.trim()
    if (!trimmed || trimmed === baseName) { cancelEditName(); return }
    setNameSaving(true); setNameError(null)
    try {
      applyUpdate(await patchFile(file.id, { filename: trimmed + ext }))
      setEditingName(false)
    } catch (err) { setNameError(err.message) } finally { setNameSaving(false) }
  }

  const toggleFavorite = async () => {
    try { applyUpdate(await patchFile(file.id, { is_favorite: file.is_favorite ? 0 : 1 })) } catch (err) { toast.error(err.message) }
  }

  return (
  <PageHeader
    title={file.filename}
    className={cn('border-b px-3 py-2 [&>h1]:flex-1 max-md:[&>h1]:order-last max-md:[&>h1]:basis-full', editingName && '[&>h1]:sr-only')}
    leading={
      <Button variant="ghost" onClick={() => navigate(`/library?${navParams.toString()}`)} aria-label="Back to library">
        <RiArrowLeftLine data-icon="inline-start" /> Back
      </Button>
    }
  >

    {editingName ? (
      <div className="flex min-w-0 max-w-lg flex-1 items-center gap-1.5 max-md:order-last max-md:basis-full">
        <Input
          autoFocus
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') saveEditName(); if (e.key === 'Escape') cancelEditName() }}
          disabled={nameSaving}
          aria-label="File name"
          aria-invalid={!!nameError}
          className="h-7 flex-1"
        />
        {ext && <span className="text-xs text-muted-foreground">{ext}</span>}
        <Button size="icon-sm" variant="ghost" onClick={saveEditName} disabled={nameSaving} aria-label="Save name"><RiCheckLine /></Button>
        <Button size="icon-sm" variant="ghost" onClick={cancelEditName} aria-label="Cancel rename"><RiCloseLine /></Button>
      </div>
    ) : (
      <div className="flex min-w-0 items-center gap-1">
        <Button size="icon-sm" variant="ghost" onClick={startEditName} aria-label="Rename file"><RiPencilLine /></Button>
        {aiTagged && <Badge variant="secondary" className="text-primary"><RiSparklingLine /> AI</Badge>}
        {!!file.no_ai && <Badge variant="secondary"><RiProhibitedLine /> No AI</Badge>}
      </div>
    )}
    {nameError && <p role="alert" className="text-xs text-destructive">{nameError}</p>}

    <div className="ml-auto flex items-center gap-1.5">
      {isAdmin && file.file_type === 'video' && !file.no_ai && (
        <Button variant="outline" disabled={queued} onClick={() => ai.tag({ file_ids: [file.id] })}>
          {aiState?.status === 'tagging' ? <Spinner data-icon="inline-start" /> : <RiSparklingLine data-icon="inline-start" />}
          <span className="max-sm:sr-only">{{ waiting: 'Waiting for AI', tagging: 'Tagging…' }[aiState?.status] ?? 'Tag with AI'}</span>
        </Button>
      )}
      <Button variant="outline" onClick={toggleFavorite} aria-pressed={!!file.is_favorite}>
        {file.is_favorite ? <RiStarFill data-icon="inline-start" className="text-warning" /> : <RiStarLine data-icon="inline-start" />}
        <span className="max-sm:sr-only">{file.is_favorite ? 'Favorited' : 'Favorite'}</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="icon" aria-label="File actions" />}>
          <RiMoreLine />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem render={<a href={downloadUrl(file.id)} download={file.filename} />}>
            <RiDownloadLine /> Download
          </DropdownMenuItem>
          {file.file_type === 'video' && <AiMenuItems file={file} />}
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <RiDeleteBinLine /> Move to Trash
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  </PageHeader>
  )
}
