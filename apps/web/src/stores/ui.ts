/**
 * Client-only preferences, persisted to localStorage: theme, sound cues,
 * the bots' computer's screen quality, right panel, sidebar width and the last opened section (used by `/` to restore the app
 * where the user left it). The open thread panel is session state and is not
 * persisted.
 */

import { type SoundChoices, soundChoices, type SoundKind } from '@hermes/shared'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import type { FloatingMessage } from '../lib/bridge'
import type { ComputerQuality } from '../lib/types'

export type ThemePreference = 'dark' | 'light' | 'system'

export interface MiniMessage extends FloatingMessage {
  id: string
  section: string
  current: () => boolean
  status: 'queued' | 'sending' | 'failed' | 'unconfirmed'
}

export interface LastSection {
  bot: string
  /** install_id of the daemon the section belongs to, when known. */
  daemon?: string
  section: string
}

/** The private bot-to-bot conversation opened in the main view: `peer` asking `bot` for help. */
export interface ThreadRef {
  /** The bot that was asked; the thread is a section of its. */
  bot: string
  /** The bot that asked. */
  peer: string
  /** Known once the ask completed; otherwise the view looks the thread up. */
  sectionId?: string
}

/** The side panel's tabs: the bot at a glance, what the chat holds, its soul and memory, its computer. */
export type PanelTab = 'computer' | 'details' | 'fingerprint' | 'library'

export interface UiState {
  /** Experimental: Settings, Plugins opens as a table of every bot against every plugin. */
  accessTable: boolean
  floatingBot: boolean
  setFloatingBot: (on: boolean) => void
  /** The desktop app can temporarily show just this chat. Never restored on launch. */
  miniChat: { section: string; previousPanel: boolean } | null
  openMiniChat: (section: string) => void
  exitMiniChat: () => void
  /** Unsent questions stay in memory across expansion, separate from the chat draft. */
  miniMessages: MiniMessage[]
  addMiniMessage: (message: MiniMessage) => void
  updateMiniMessage: (
    message: MiniMessage,
    status: MiniMessage['status'] | null
  ) => MiniMessage | undefined
  closeThread: () => void
  /** How the bots' computer's screen streams to this device: each network differs. */
  computerQuality: ComputerQuality
  lastSection: LastSection | null
  /** The bot clicked in the roster whose chat the daemon has not named yet. */
  openingBot: null | string
  /** That bot, while the chat column shows it opening; the profile panel follows. */
  openingShown: null | string
  openThread: (thread: ThreadRef) => void
  /** A finished ask learned the thread's id: fill it in if that thread is open. */
  resolveThread: (bot: string, peer: string, sectionId: string) => void
  /** Opens the side panel on a tab, as the chat's step line does for Computer. */
  openPanel: (tab: PanelTab) => void
  panelTab: PanelTab
  /** Section id while the main route itself is showing a direct peer-thread URL (`/b/$bot/s/$section`). */
  peerRoute: null | string
  rightPanelOpen: boolean
  setPanelTab: (tab: PanelTab) => void
  setAccessTable: (on: boolean) => void
  setComputerQuality: (quality: ComputerQuality) => void
  setLastSection: (value: LastSection | null) => void
  setOpeningBot: (bot: null | string) => void
  setOpeningShown: (bot: null | string) => void
  setPeerRoute: (sectionId: null | string) => void
  setSidebarWidth: (width: number) => void
  setSound: (kind: SoundKind, id: number) => void
  setTheme: (theme: ThemePreference) => void
  sidebarWidth: number
  notificationSounds: SoundChoices
  theme: ThemePreference
  thread: null | ThreadRef
  /** Bumped when the daemon reports a section changed while a thread is open: read it again. */
  threadChanged: number
  /** Monotonic generation bumped on every thread open, close, route change, or lookup start. */
  threadNav: number
  beginThreadLookup: () => number
  toggleRightPanel: (open?: boolean) => void
  touchThread: (sectionId?: string) => void
}

export const SIDEBAR_MIN_WIDTH = 240
export const SIDEBAR_MAX_WIDTH = 480

export const useUi = create<UiState>()(
  persist(
    (set, get) => ({
      accessTable: false,
      floatingBot: true,
      miniChat: null,
      miniMessages: [],
      computerQuality: 'auto',
      lastSection: null,
      openingBot: null,
      openingShown: null,
      panelTab: 'details',
      peerRoute: null,
      rightPanelOpen: true,
      sidebarWidth: 280,
      notificationSounds: soundChoices(),
      theme: 'system',
      thread: null,
      threadChanged: 0,
      threadNav: 0,

      setTheme(theme) {
        set({ theme })
        applyTheme(theme)
      },

      setSound(kind, id) {
        set(state => ({ notificationSounds: { ...state.notificationSounds, [kind]: id } }))
      },

      setAccessTable(accessTable) {
        set({ accessTable })
      },

      setFloatingBot(floatingBot) {
        set({ floatingBot })
      },

      openMiniChat(section) {
        set(state => ({
          miniChat: { section, previousPanel: state.rightPanelOpen },
          rightPanelOpen: false
        }))
      },

      exitMiniChat() {
        const mini = get().miniChat

        if (mini) {
          set({ miniChat: null, rightPanelOpen: mini.previousPanel })
        }
      },

      addMiniMessage(message) {
        set(state => ({ miniMessages: [...state.miniMessages, message] }))
      },

      // Only the holder of the current version can start or finish a send.
      // A late upload cannot restore a dismissed or cleared question.
      updateMiniMessage(message, status) {
        const { miniMessages } = get()

        if (!miniMessages.includes(message)) {
          return
        }

        const next = status ? { ...message, status } : undefined

        set({
          miniMessages: next
            ? miniMessages.map(item => (item === message ? next : item))
            : miniMessages.filter(item => item !== message)
        })

        return next
      },

      setComputerQuality(computerQuality) {
        set({ computerQuality })
      },

      openPanel(tab) {
        set({ panelTab: tab, rightPanelOpen: true })
      },

      setPanelTab(tab) {
        set({ panelTab: tab })
      },

      toggleRightPanel(open) {
        set(state => ({ rightPanelOpen: open ?? !state.rightPanelOpen }))
      },

      setSidebarWidth(width) {
        set({
          sidebarWidth: Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)))
        })
      },

      setLastSection(value) {
        set({ lastSection: value })
      },

      setOpeningBot(openingBot) {
        set({ openingBot })
      },

      setOpeningShown(openingShown) {
        set({ openingShown })
      },

      setPeerRoute(peerRoute) {
        set(state => ({ peerRoute, threadNav: state.threadNav + 1 }))
      },

      beginThreadLookup() {
        const next = get().threadNav + 1
        set({ threadNav: next })

        return next
      },

      openThread(thread) {
        set(state => ({ thread, threadNav: state.threadNav + 1 }))
      },

      closeThread() {
        set(state => ({ thread: null, threadNav: state.threadNav + 1 }))
      },

      // Only the open thread's changes matter (overlay or direct peer URL), or any change while an overlay id is still unknown.
      touchThread(sectionId) {
        set(state => {
          const overlayMatch =
            Boolean(state.thread) &&
            (!state.thread!.sectionId || !sectionId || sectionId === state.thread!.sectionId)

          const routeMatch =
            Boolean(state.peerRoute) && (!sectionId || sectionId === state.peerRoute)

          return overlayMatch || routeMatch ? { threadChanged: state.threadChanged + 1 } : state
        })
      },

      resolveThread(bot, peer, sectionId) {
        set(state =>
          state.thread && state.thread.bot === bot && state.thread.peer === peer
            ? { thread: { ...state.thread, sectionId: state.thread.sectionId ?? sectionId } }
            : state
        )
      }
    }),
    {
      name: 'hexbot.ui',
      partialize: ({
        accessTable,
        floatingBot,
        computerQuality,
        lastSection,
        miniChat,
        panelTab,
        rightPanelOpen,
        sidebarWidth,
        notificationSounds,
        theme
      }) => ({
        accessTable,
        floatingBot,
        computerQuality,
        lastSection,
        panelTab,
        rightPanelOpen: miniChat?.previousPanel ?? rightPanelOpen,
        sidebarWidth,
        notificationSounds,
        theme
      }),
      version: 1
    }
  )
)

/**
 * Themes follow the system unless the user pinned one; `tokens.css` reads
 * `data-theme` off the document element.
 */
export function applyTheme(theme: ThemePreference): void {
  if (typeof document === 'undefined') {
    return
  }

  if (theme === 'system') {
    document.documentElement.removeAttribute('data-theme')

    return
  }

  document.documentElement.setAttribute('data-theme', theme)
}

export function uiActions(): UiState {
  return useUi.getState()
}
