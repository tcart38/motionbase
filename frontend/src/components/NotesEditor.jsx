import React, { useCallback, useEffect, useRef, useState } from 'react'
import { RiCheckLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Textarea } from '@/components/ui/textarea.jsx'
import { patchFile } from '@/api/client.js'

export function SaveIndicator({ state }) {
  if (state === 'saving') return <span className="text-xs text-muted-foreground" role="status">Saving…</span>
  if (state === 'saved') return <span className="flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400" role="status"><RiCheckLine className="size-3" /> Saved</span>
  return null
}

/**
 * Notes textarea that autosaves 800 ms after typing stops (and on blur).
 * Drafts are kept per file id: switching files flushes the previous file's pending edit to that
 * file (never the new one) and restores any unsaved draft if you come back before it saved.
 */
export default function NotesEditor({ file, onSaved }) {
  const [value, setValue] = useState(file.notes || '')
  const [state, setState] = useState('idle')
  const timer = useRef(null)
  const currentId = useRef(file.id)
  // id -> { value, saved }: what is in the textarea vs what the server has, per file.
  const drafts = useRef(new Map([[file.id, { value: file.notes || '', saved: file.notes || '' }]]))

  const saveFile = useCallback(async (id) => {
    const d = drafts.current.get(id)
    if (!d || d.value === d.saved) return
    const sent = d.value
    const isCurrent = () => currentId.current === id
    if (isCurrent()) setState('saving')
    try {
      const updated = await patchFile(id, { notes: sent })
      d.saved = sent
      if (d.value === d.saved && !isCurrent()) drafts.current.delete(id)
      onSaved(updated)
      if (isCurrent()) {
        setState('saved')
        setTimeout(() => setState((s) => (s === 'saved' ? 'idle' : s)), 1500)
      }
    } catch (err) {
      toast.error(`Could not save notes: ${err.message}`)
      if (isCurrent()) setState('idle')
    }
  }, [onSaved])

  const save = useCallback(() => {
    clearTimeout(timer.current)
    return saveFile(currentId.current)
  }, [saveFile])

  useEffect(() => {
    if (currentId.current === file.id) return
    // Switching files: save the old file's edit to the old file, then load the new file's text.
    clearTimeout(timer.current)
    saveFile(currentId.current)
    currentId.current = file.id
    const draft = drafts.current.get(file.id)
    const next = draft ? draft.value : file.notes || ''
    if (!draft) drafts.current.set(file.id, { value: next, saved: next })
    setValue(next)
    setState('idle')
  }, [file.id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => { save() }, [save])

  return (
    <div className="flex h-full flex-col gap-2">
      <Textarea
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          drafts.current.get(currentId.current).value = e.target.value
          clearTimeout(timer.current)
          timer.current = setTimeout(save, 800)
        }}
        onBlur={save}
        placeholder="Notes about this clip: what it shows, techniques, where it could be used…"
        aria-label="Notes"
        className="min-h-40 flex-1 resize-none leading-relaxed"
      />
      <div className="h-4"><SaveIndicator state={state} /></div>
    </div>
  )
}

