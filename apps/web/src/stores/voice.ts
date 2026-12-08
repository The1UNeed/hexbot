/**
 * Settings, Voice: what transcribes and what else there is. Read when the
 * page opens, on `hexbot.voice.changed`, which every change sends, and each
 * second while a model downloads.
 */

import { useEffect } from 'react'
import { create } from 'zustand'

import { voiceStatus } from '../lib/api'
import { voiceInstalled, voiceOn, type VoiceStatus } from '../lib/voice'

import { connectionRead, useConnection } from './connection'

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
    useVoicePlugin.setState(voicePluginState(status))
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

interface VoicePluginState {
  /** Voice is installed on the daemon; null until known. */
  installed: boolean | null
  /** Voice is installed and turned on; null until known. */
  on: boolean | null
  refresh: () => Promise<void>
}

function voicePluginState(status: null | VoiceStatus): Pick<VoicePluginState, 'installed' | 'on'> {
  return { installed: voiceInstalled(status), on: voiceOn(status) }
}

/**
 * The read in flight, whether its connection is still the one open, and
 * whether a change came while it was out, which another read answers.
 */
let asking: null | { again: boolean; current: () => boolean; read: Promise<void> } = null

/**
 * Whether Voice is installed, for the Settings list, and turned on, for the
 * microphone button. Read once for each connection and again on
 * `hexbot.voice.changed`.
 */
export const useVoicePlugin = create<VoicePluginState>(set => ({
  installed: null,
  on: null,

  refresh() {
    // Another daemon's read in flight says nothing about this one.
    if (asking?.current()) {
      asking.again = true

      return asking.read
    }

    const current = connectionRead()

    const read = voiceStatus()
      .then(
        status => {
          if (current()) {
            set(voicePluginState(status))
          }
        },
        // A daemon without Voice.
        () => {
          if (current()) {
            set(voicePluginState(null))
          }
        }
      )
      .finally(() => {
        if (asking?.read === read) {
          const again = asking.again && current()

          asking = null

          if (again) {
            void useVoicePlugin.getState().refresh()
          }
        }
      })

    asking = { again: false, current, read }

    return read
  }
}))

/** Voice is installed on the daemon this app is connected to. */
export function useVoiceInstalled(): boolean {
  useVoiceRead()

  return useVoicePlugin(state => state.installed) === true
}

/** Voice is installed and turned on, so the microphone shows. */
export function useVoiceOn(): boolean {
  useVoiceRead()

  return useVoicePlugin(state => state.on) === true
}

/** Reads Voice once for each connection, however many places ask. */
function useVoiceRead(): void {
  const target = useConnection(state => state.target)
  const connects = useConnection(state => state.connects)

  useEffect(() => {
    // Once for each connection, however many places ask.
    if (readFor.target !== target || readFor.connects !== connects) {
      readFor = { connects, target }
      useVoicePlugin.setState({ installed: null, on: null })
      void useVoicePlugin.getState().refresh()
    }
  }, [connects, target])
}

let readFor: { connects: number; target: unknown } = { connects: -1, target: undefined }

export function refreshVoiceIfLoaded(): void {
  void useVoicePlugin.getState().refresh()

  if (useVoiceSettings.getState().loaded) {
    void useVoiceSettings.getState().refresh()
  }
}
