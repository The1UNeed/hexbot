/**
 * Settings, Voice: what transcribes and what else there is. Read when the
 * page opens, on `hexbot.voice.changed`, which every change sends, and each
 * second while a model downloads.
 */

import { create } from 'zustand'

import { voiceStatus } from '../lib/api'
import type { VoiceStatus } from '../lib/voice'

import { connectionRead } from './connection'

interface VoiceSettingsState {
  error: null | string
  /** The page is open; events refresh only then. */
  loaded: boolean
  /** Starts over for the page as it opens; returns what closing it does. */
  open: () => () => void
  /** The status a change answered with. */
  put: (status: VoiceStatus) => void
  refresh: () => Promise<void>
  status: null | VoiceStatus
}

/** Only the newest read or change may say what the status is. */
let latest = 0
let timer: ReturnType<typeof setTimeout> | undefined

export const useVoiceSettings = create<VoiceSettingsState>((set, get) => {
  const show = (status: VoiceStatus) => {
    set({ error: null, status })
    clearTimeout(timer)

    if (get().loaded && status.download && !status.download.error) {
      timer = setTimeout(() => void get().refresh(), 1000)
    }
  }

  return {
    error: null,
    loaded: false,
    status: null,

    open() {
      latest++
      clearTimeout(timer)
      set({ error: null, loaded: true, status: null })
      void get().refresh()

      return () => {
        latest++
        clearTimeout(timer)
        set({ loaded: false })
      }
    },

    put(status) {
      latest++
      show(status)
    },

    async refresh() {
      const current = connectionRead()
      const mine = ++latest

      try {
        const status = await voiceStatus()

        if (current() && mine === latest) {
          show(status)
        }
      } catch (error) {
        if (current() && mine === latest) {
          const { loaded, status } = get()

          set({ error: error instanceof Error ? error.message : String(error) })

          // The download goes on without this page, so it keeps asking.
          if (loaded && status?.download && !status.download.error) {
            clearTimeout(timer)
            timer = setTimeout(() => void get().refresh(), 3000)
          }
        }
      }
    }
  }
})

export function refreshVoiceIfLoaded(): void {
  if (useVoiceSettings.getState().loaded) {
    void useVoiceSettings.getState().refresh()
  }
}
