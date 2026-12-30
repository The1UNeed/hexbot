import { useEffect, useState } from 'react'

import { useConnection } from '../stores/connection'

import { searchEverywhere } from './api'
import type { FoundEverywhere, FoundPlace } from './types'

/** Typing settles this long before the daemon searches. */
const SETTLE_MS = 200

export interface Everywhere {
  error: null | string
  /** What the last answered search found; it stays while the next one runs. */
  found: FoundEverywhere | null
  /** True until the daemon has answered for what is typed now. */
  searching: boolean
}

const NOTHING: Everywhere = { error: null, found: null, searching: false }

/** True while the daemon can search every chat and room, not only names. */
export const useSearchesEverywhere = () =>
  useConnection(state => state.daemon?.search === true && state.status === 'connected')

/**
 * What `query` finds in every chat and room. An older daemon can't, so its
 * search box finds names only.
 */
export function useEverywhere(query: string): Everywhere {
  const words = query.trim()
  const able = useSearchesEverywhere()
  const [answer, setAnswer] = useState<Omit<Everywhere, 'searching'> & { query: string }>()
  const wanted = able ? words : ''

  useEffect(() => {
    if (!wanted) {
      setAnswer(undefined)

      return
    }

    let current = true

    const timer = setTimeout(() => {
      void searchEverywhere(wanted).then(
        found => current && setAnswer({ error: null, found, query: wanted }),
        (error: unknown) =>
          current &&
          setAnswer({
            error: error instanceof Error ? error.message : String(error),
            found: null,
            query: wanted
          })
      )
    }, SETTLE_MS)

    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [wanted])

  if (!wanted) {
    return NOTHING
  }

  return {
    error: answer?.error ?? null,
    found: answer?.found ?? null,
    searching: answer?.query !== wanted
  }
}

/** One result's own key: a message can hold several files and visuals. */
export const foundKey = (place: FoundPlace, rest = '') =>
  `found:${place.section_id ?? place.room_id}:${place.id}:${rest}`
