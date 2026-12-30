import { type RefObject, useEffect, useRef } from 'react'

import type { SearchJump } from '../../stores/search'

/** How long a found message stays marked. */
const FLASH_MS = 1600

/** Close enough to the newest message that the transcript follows it. */
export const nearEnd = (node: HTMLElement) =>
  node.scrollHeight - node.scrollTop - node.clientHeight < 80

/**
 * Scrolls the transcript to the message a search result asked for and marks
 * it for a moment. Rows carry `data-search-id`; `row` is the one that shows
 * the result, once the conversation holds it. `ready` changes when the window
 * widened, so a result older than the shown part lands once it renders.
 * `onLand` lets the transcript stop following its newest message. The scroll
 * is not animated: messages arriving as the chat opens would cut it short.
 */
export function useSearchJump(
  viewport: RefObject<HTMLElement | null>,
  jump: null | SearchJump,
  row: string | undefined,
  ready: unknown,
  onLand: (node: HTMLElement) => void
): void {
  // The request itself, not its nonce: a new conversation starts nonces over.
  const done = useRef<typeof jump>(null)

  useEffect(() => {
    const node = viewport.current

    if (!jump || row === undefined || !node || done.current === jump) {
      return
    }

    const found = node.querySelector<HTMLElement>(`[data-search-id="${CSS.escape(row)}"]`)

    if (!found) {
      return
    }

    done.current = jump
    found.scrollIntoView({ block: 'center' })
    onLand(node)
    found.classList.remove('hex-search-flash')
    // Restart the mark when the same row is found again.
    void found.offsetWidth
    found.classList.add('hex-search-flash')
    // Not cleared on a later render: the mark must come off even if the window widens again.
    window.setTimeout(() => found.classList.remove('hex-search-flash'), FLASH_MS)
  }, [jump, onLand, ready, row, viewport])
}
