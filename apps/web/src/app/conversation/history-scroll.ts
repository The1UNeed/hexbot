import { type HTMLAttributes, type RefObject, useLayoutEffect, useRef } from 'react'

/** Reveal one page as the reader scrolls up to the oldest visible messages. */
export function useHistoryScroll(
  viewport: RefObject<HTMLDivElement | null>,
  conversation: string | undefined,
  first: number | string | undefined,
  loadEarlier: (() => void) | undefined,
  pending = false
) {
  const previous = useRef<number | null>(null)
  const touch = useRef<number | undefined>(undefined)

  const anchor = useRef<{
    first: typeof first
    row: HTMLElement | null
    offset: number
    top: number
  } | null>(null)

  useLayoutEffect(() => {
    previous.current = null
    anchor.current = null
  }, [conversation])

  useLayoutEffect(() => {
    const node = viewport.current
    const saved = anchor.current

    if (node && saved && saved.first !== first) {
      // A streaming reply below the reader can grow while the page is in flight.
      if (saved.row && node.contains(saved.row)) {
        node.scrollTop = saved.top + saved.row.offsetTop - saved.offset
      }

      previous.current = node.scrollTop
      anchor.current = null
    } else if (!pending) {
      // A failed or stale read added nothing. The next scroll can try again.
      anchor.current = null
    }
  }, [first, pending, viewport])

  const earlier = (node: HTMLDivElement) => {
    if (loadEarlier && !pending && !anchor.current) {
      const row = node.querySelector<HTMLElement>('[data-search-id]')
      anchor.current = { first, row, offset: row?.offsetTop ?? 0, top: node.scrollTop }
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

  // At the top, even a short page needs to respond to an upward gesture.
  const edgeProps: HTMLAttributes<HTMLDivElement> = {
    tabIndex: loadEarlier ? 0 : undefined,
    onWheel: ({ currentTarget, deltaY }) => {
      if (deltaY < 0 && currentTarget.scrollTop <= 0) {
        earlier(currentTarget)
      }
    },
    onKeyDown: ({ currentTarget, target, key }) => {
      if (
        target === currentTarget &&
        currentTarget.scrollTop <= 0 &&
        ['ArrowUp', 'PageUp', 'Home'].includes(key)
      ) {
        earlier(currentTarget)
      }
    },
    onTouchStart: ({ touches }) => {
      touch.current = touches[0]?.clientY
    },
    onTouchMove: ({ currentTarget, touches }) => {
      if (touch.current !== undefined && touches[0] && touches[0].clientY > touch.current + 10) {
        touch.current = undefined

        if (currentTarget.scrollTop <= 0) {
          earlier(currentTarget)
        }
      }
    }
  }

  return { onScroll, edgeProps }
}
