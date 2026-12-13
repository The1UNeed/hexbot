import { type RefObject, useLayoutEffect, useRef, type WheelEvent } from 'react'

/** Reveal one page as the reader scrolls up to the oldest visible messages. */
export function useHistoryScroll(
  viewport: RefObject<HTMLDivElement | null>,
  conversation: string | undefined,
  first: number | string | undefined,
  loadEarlier: (() => void) | undefined,
  pending = false
) {
  const previous = useRef<number | null>(null)
  const anchor = useRef<{ first: typeof first; height: number; top: number } | null>(null)

  useLayoutEffect(() => {
    previous.current = null
    anchor.current = null
  }, [conversation])

  useLayoutEffect(() => {
    const node = viewport.current
    const saved = anchor.current

    if (node && saved && saved.first !== first) {
      node.scrollTop = saved.top + node.scrollHeight - saved.height
      previous.current = node.scrollTop
      anchor.current = null
    } else if (!pending) {
      // A failed or stale read added nothing. The next scroll can try again.
      anchor.current = null
    }
  }, [first, pending, viewport])

  const earlier = (node: HTMLDivElement) => {
    if (loadEarlier && !pending && !anchor.current) {
      anchor.current = { first, height: node.scrollHeight, top: node.scrollTop }
      loadEarlier()
    }
  }

  const onScroll = (node: HTMLDivElement) => {
    const from = previous.current ?? node.scrollHeight - node.clientHeight
    previous.current = node.scrollTop

    if (anchor.current) {
      // The reader can keep scrolling while a page is on its way.
      anchor.current.top = node.scrollTop
    } else if (node.scrollTop < from && node.scrollTop <= 100) {
      earlier(node)
    }
  }

  // At the edge (including a page shorter than the viewport) the wheel
  // still moves, but the browser has no scroll event to send.
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0 && event.currentTarget.scrollTop <= 0) {
      earlier(event.currentTarget)
    }
  }

  return { onScroll, onWheel }
}
