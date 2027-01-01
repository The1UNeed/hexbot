import { useLayoutEffect } from 'react'

import { getBridge } from '../../lib/bridge'
import { connectionRead, useConnection } from '../../stores/connection'

// The desktop button can switch chats from outside the app. Hold the
// interrupted draft in memory until the user returns to its composer.
// Bot chat text already lives in the drafts store. Keep files without their
// old upload IDs or previews so the chat can stage them again on return.
let keep: (() => void) | undefined

export function currentDraft() {
  return keep
}

function interruptedDraft<T>() {
  const held = new Map<string, { valid: () => boolean; value: T }>()

  useConnection.subscribe((next, previous) => {
    if (
      next.target !== previous.target ||
      next.epoch !== previous.epoch ||
      next.status === 'unauthorized'
    ) {
      held.clear()
    }
  })

  return function useInterruptedDraft(
    id: string | null,
    read: () => T | undefined,
    restore: (value: T) => void
  ) {
    useLayoutEffect(() => {
      if (!id) {
        return
      }

      const saved = held.get(id)
      held.delete(id)

      if (saved?.valid()) {
        restore(saved.value)
      }
    }, [id, restore])

    useLayoutEffect(() => {
      if (!id || !getBridge()?.floatingBot) {
        return
      }

      const valid = connectionRead()

      const save = () => {
        const value = read()

        if (valid() && value !== undefined) {
          held.set(id, { valid, value })
        }
      }

      keep = save

      return () => {
        if (keep === save) {
          keep = undefined
        }
      }
    }, [id, read])
  }
}

export const useInterruptedFiles = interruptedDraft<File[]>()
export const useInterruptedRoomText = interruptedDraft<string>()
