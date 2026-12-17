import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/** Library selection: select mode, shift-click ranges, Escape to clear. The selection resets when the view (queryParams) changes. */
export function useLibrarySelection(files, queryParams) {
  const filesRef = useRef(files)
  filesRef.current = files
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const anchorRef = useRef(null)
  const selectMode = selecting || selectedIds.size > 0
  const selectedFiles = useMemo(() => files.filter((f) => selectedIds.has(f.id)), [files, selectedIds])
  const selectedRef = useRef(selectedIds)
  selectedRef.current = selectedIds

  // The selection does not survive a change of view.
  const viewKey = JSON.stringify(queryParams)
  useEffect(() => { setSelectedIds(new Set()); anchorRef.current = null }, [viewKey])

  const handleSelect = useCallback((file, { shift }) => {
    const list = filesRef.current
    setSelectedIds((prev) => {
      const next = new Set(prev)
      const anchor = anchorRef.current
      if (shift && anchor != null) {
        const a = list.findIndex((f) => f.id === anchor)
        const b = list.findIndex((f) => f.id === file.id)
        if (a !== -1 && b !== -1) {
          const [lo, hi] = a < b ? [a, b] : [b, a]
          for (let i = lo; i <= hi; i++) next.add(list[i].id)
          return next
        }
      }
      next.has(file.id) ? next.delete(file.id) : next.add(file.id)
      anchorRef.current = file.id
      return next
    })
  }, [])

  const clearSelection = useCallback(() => { setSelectedIds(new Set()); setSelecting(false); anchorRef.current = null }, [])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || selectedRef.current.size === 0) return
      if (e.defaultPrevented || document.querySelector('[role=dialog],[role=menu],[data-open]')) return
      clearSelection()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [clearSelection])

  return { filesRef, setSelecting, selectedIds, setSelectedIds, selectMode, selectedFiles, selectedRef, handleSelect, clearSelection }
}
