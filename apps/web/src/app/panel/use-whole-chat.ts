import { useEffect } from 'react'

import { useSections } from '../../stores/sections'

/** Rows read at a time from a long chat, the most the daemon sends at once. */
const WHOLE_ROWS = 2000

/**
 * A long chat holds only its newest messages. While `wanted`, such as while
 * Search, Library or Recent files is open, this reads the rest, page by page,
 * so they find what is older too. A new `request` reads on after a page failed.
 */
export function useWholeChat(section: null | string, wanted: boolean, request?: unknown): void {
  const reads = useSections(state => Boolean(wanted && section && state.earlierById[section]))

  useEffect(() => {
    if (!reads || !section) {
      return
    }

    let stopped = false

    void (async () => {
      while (!stopped && useSections.getState().earlierById[section]) {
        if (!(await useSections.getState().loadEarlier(section, WHOLE_ROWS))) {
          break
        }
      }
    })().catch(() => undefined)

    return () => {
      stopped = true
    }
  }, [reads, request, section])
}
