import { useEffect, useLayoutEffect, useRef, useState } from 'react'

const KEY = 'library:return'
// A grid card, or anything else that names itself with data-anchor.
const anchors = (el) => [...el.querySelectorAll('article, [data-anchor]')]
const idOf = (node) => node.dataset.anchor ?? node.querySelector('a[href^="/player/"]')?.pathname

function load() {
  try { return JSON.parse(sessionStorage.getItem(KEY)) } catch { return null }
}

/**
 * Puts the scroll container back where it was left. The position is the first visible item plus its offset
 * (card heights are estimates until painted, so pixels alone drift), tied to the view's query string.
 * `query` is the infinite query behind the list: pages missing from the cache are fetched again first.
 */
export function useReturnScroll(scrollRef, { view, moments, query }) {
  const [saved] = useState(load)
  const pending = useRef(saved?.view === view ? saved : null)
  const latest = useRef()
  latest.current = { view, moments }
  const pages = useRef(0)
  pages.current = query.data?.pages.length ?? 0

  // Saved on the way out, however the user leaves. An unfinished restore keeps the older, good position.
  useLayoutEffect(() => {
    const el = scrollRef.current
    const save = () => {
      if (pending.current || !pages.current) return
      const { top } = el.getBoundingClientRect()
      const node = anchors(el).find((n) => n.getBoundingClientRect().bottom > top)
      try {
        sessionStorage.setItem(KEY, JSON.stringify({
          ...latest.current, pages: pages.current, scrollTop: el.scrollTop,
          id: node && idOf(node), offset: node && node.getBoundingClientRect().top - top,
        }))
      } catch { /* ignore */ }
    }
    window.addEventListener('pagehide', save)
    return () => { window.removeEventListener('pagehide', save); save() }
  }, [scrollRef])

  // The user taking over cancels a restore that is still loading.
  useEffect(() => {
    const cancel = () => { pending.current = null }
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown']
    events.forEach((e) => window.addEventListener(e, cancel, { passive: true }))
    return () => events.forEach((e) => window.removeEventListener(e, cancel))
  }, [])

  const { data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query
  useLayoutEffect(() => {
    const p = pending.current
    if (p && p.view !== view) pending.current = null
    // moments !== p.moments: settings are still loading, so the other list is showing for now.
    if (!pending.current || p.moments !== moments || !data) return
    const el = scrollRef.current
    const node = anchors(el).find((n) => idOf(n) === p.id)
    if (!node && hasNextPage && !isFetchNextPageError && data.pages.length < p.pages) {
      if (!isFetching) fetchNextPage()
      return
    }
    if (!node) {
      el.scrollTop = p.scrollTop
      pending.current = null
      return
    }
    // Cards swap estimated heights for real ones as they paint, so keep the item in place for a few frames.
    let frame
    let left = 30
    const align = () => {
      if (pending.current !== p) return
      el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - p.offset
      if (--left) frame = requestAnimationFrame(align)
      else pending.current = null
    }
    align()
    return () => cancelAnimationFrame(frame)
  }, [scrollRef, view, moments, data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage])
}
