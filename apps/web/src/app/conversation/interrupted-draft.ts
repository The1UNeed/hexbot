import { useLayoutEffect } from 'react'

import { getBridge } from '../../lib/bridge'
import { connectionRead, onDaemonChange, useConnection } from '../../stores/connection'

// The desktop button can switch chats from outside the app. Hold the
// interrupted draft in memory until the user returns to its composer.
// Bot chat text already lives in the drafts store. Keep files without their
// old upload IDs or previews so the chat can stage them again on return.
let keep: (() => void) | undefined

export function currentDraft() {
  return keep
}

function interruptedDraft<T>() {
  const held = new Map<string, T>()
  onDaemonChange(() => held.clear())

  return function useInterruptedDraft(
    id: string | null,
    read: () => T | undefined,
    restore: (value: T) => void
  ) {
    const ready = useConnection(state => state.status === 'connected' && !!state.daemon)

    useLayoutEffect(() => {
      if (!id || !ready) {
        return
      }

      const saved = held.get(id)

      if (saved !== undefined) {
        held.delete(id)
        restore(saved)
      }
    }, [id, ready, restore])

    useLayoutEffect(() => {
      if (!id || !getBridge()?.floatingBot) {
        return
      }

      // Only the navigation that interrupts the draft belongs to this socket.
      const valid = connectionRead()

      const save = () => {
        const value = read()

        if (valid() && value !== undefined) {
          held.set(id, value)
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
