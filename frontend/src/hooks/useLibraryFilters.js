import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { getSettings } from '@/api/client.js'
import { GRID_SIZES } from '@/components/library/LibraryToolbar.jsx'

/** The Library's filters, sort, grid size and moments view, all kept in the URL, plus the handlers that change them. */
export function useLibraryFilters() {
  const [searchParams, setSearchParams] = useSearchParams()
  // Filters live in the URL: shareable, and they survive opening a video and coming back.
  const selectedTags = useMemo(
    () => new Set((searchParams.get('tags') || '').split(',').filter(Boolean).map(Number)),
    [searchParams]
  )
  const sort = searchParams.get('sort') || 'date_added'
  const order = searchParams.get('order') || 'desc'
  const search = searchParams.get('search') || ''
  const favorites = searchParams.get('favorites') === '1'
  const untagged = searchParams.get('untagged') === '1'
  const ai = searchParams.get('source') === 'agent'
  const uploader = searchParams.get('uploader') || ''
  const durationMin = searchParams.get('duration_min') || ''
  const durationMax = searchParams.get('duration_max') || ''
  const folder = searchParams.get('folder') || ''
  const subfolders = searchParams.get('subfolders') !== '0'
  // Moments (preview): the Library can switch between Files and the moments inside clips (URL: mview=moments)
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: getSettings, staleTime: 60_000 })
  const momentsOn = settings?.moments_enabled === 'true' || settings?.moments_enabled === true
  const momentView = momentsOn && searchParams.get('mview') === 'moments'
  const momentTagIds = (searchParams.get('mtags') || '').split(',').filter(Boolean).map(Number)
  const gridSize = (() => {
    let saved = null
    try { saved = localStorage.getItem('gridSize') } catch { /* ignore */ }
    const raw = searchParams.get('grid') ?? saved
    const i = raw == null || raw === '' ? NaN : Number(raw)
    return Number.isInteger(i) && i >= 0 && i < GRID_SIZES.length ? i : 2
  })()

  const updateParams = useCallback((mutate) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      mutate(next)
      return next
    }, { replace: true })
  }, [setSearchParams])

  const [searchInput, setSearchInput] = useState(search)
  useEffect(() => { setSearchInput(search) }, [search])
  useEffect(() => {
    const t = setTimeout(() => {
      if (searchInput !== search) updateParams((p) => (searchInput ? p.set('search', searchInput) : p.delete('search')))
    }, 300)
    return () => clearTimeout(t)
  }, [searchInput, search, updateParams])

  const queryParams = useMemo(() => ({
    view: 'all',
    collapse: '1',
    sort,
    order,
    tags: [...selectedTags].join(',') || undefined,
    search: search || undefined,
    favorites: favorites ? '1' : undefined,
    untagged: untagged ? '1' : undefined,
    source: ai ? 'agent' : undefined,
    uploader: uploader || undefined,
    duration_min: durationMin || undefined,
    duration_max: durationMax || undefined,
    folder: folder || undefined,
    subfolders: folder && folder !== 'none' ? (subfolders ? '1' : '0') : undefined,
  }), [selectedTags, sort, order, search, favorites, untagged, ai, uploader, durationMin, durationMax, folder, subfolders])

  // ----- Filter handlers
  const toggleTag = (id) => updateParams((p) => {
    const set = new Set((p.get('tags') || '').split(',').filter(Boolean).map(Number))
    const adding = !set.has(id)
    set.has(id) ? set.delete(id) : set.add(id)
    set.size ? p.set('tags', [...set].join(',')) : p.delete('tags')
    if (adding) p.delete('untagged') // "no tags" and a specific tag contradict each other
  })
  const toggleFlag = (flag) => updateParams((p) => {
    const key = flag === 'ai' ? 'source' : flag
    const val = flag === 'ai' ? 'agent' : '1'
    if (p.get(key) === val) p.delete(key)
    else {
      p.set(key, val)
      if (flag === 'untagged') p.delete('tags')
    }
  })
  const clearFilters = () => updateParams((p) => { ['tags', 'favorites', 'untagged', 'source', 'search', 'uploader', 'duration_min', 'duration_max'].forEach((k) => p.delete(k)) })
  const filterCount = selectedTags.size + [favorites, untagged, ai, uploader, durationMin || durationMax].filter(Boolean).length
  const filtersActive = filterCount > 0 || !!search

  return {
    searchParams, updateParams, selectedTags, sort, order, search, favorites, untagged, ai, uploader, durationMin, durationMax, folder, subfolders,
    momentsOn, momentView, momentTagIds, gridSize, searchInput, setSearchInput, queryParams,
    toggleTag, toggleFlag, clearFilters, filterCount, filtersActive,
  }
}
