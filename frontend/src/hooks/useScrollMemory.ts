import { useLayoutEffect, useRef, type RefObject } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'

const RESTORE_FOR_MS = 1500

/**
 * All pages share one scroll container, so without this a new page opens as
 * far down as the previous one was. A new page starts at the top; going back
 * returns to where that page was, waiting briefly for its content to load.
 */
export function useScrollMemory(ref: RefObject<HTMLElement | null>) {
  const { key, pathname, hash } = useLocation()
  const navigationType = useNavigationType()
  const positions = useRef(new Map<string, number>())
  const seenPath = useRef(pathname)
  const current = useRef(key)

  // Scroll events, not a read on leaving: by then the next page is drawn and
  // the browser may already have moved the container.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const onScroll = () => { positions.current.set(current.current, el.scrollTop) }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [ref])

  useLayoutEffect(() => {
    const el = ref.current
    const previousKey = current.current
    current.current = key
    if (seenPath.current === pathname) {
      // Same page, new URL (a filter, a tab): stay, and keep the position known.
      const kept = positions.current.get(previousKey)
      if (kept !== undefined && !positions.current.has(key)) positions.current.set(key, kept)
      return
    }
    seenPath.current = pathname
    if (!el || hash) return

    const target = navigationType === 'POP' ? positions.current.get(key) ?? 0 : 0
    el.scrollTop = target
    if (target === 0 || el.scrollTop >= target - 1) return

    // Not tall enough yet. Try again while it loads, unless the person scrolls.
    let frame = 0
    const until = performance.now() + RESTORE_FOR_MS
    const stop = () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('wheel', stop)
      el.removeEventListener('touchstart', stop)
    }
    const retry = () => {
      el.scrollTop = target
      if (el.scrollTop >= target - 1 || performance.now() > until) stop()
      else frame = requestAnimationFrame(retry)
    }
    el.addEventListener('wheel', stop, { passive: true })
    el.addEventListener('touchstart', stop, { passive: true })
    frame = requestAnimationFrame(retry)
    return stop
  }, [key, pathname, hash, navigationType, ref])
}
