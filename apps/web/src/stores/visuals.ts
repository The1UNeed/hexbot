/**
 * Visuals and files open beside the chat, as tabs in the side panel, and the
 * Recent page that lists the chat's files to open. They belong to the chat
 * they were opened from: leaving it closes them all. Not persisted.
 */

import { create } from 'zustand'

import type { Visual } from '../app/conversation/visual'

/** A file the user attached or the bot wrote, opened beside the chat. */
export interface FileTab {
  file: {
    mime: string
    /** Where the daemon keeps it; absent for a file only this page holds. */
    path?: string
    /** The chat takes the user's messages, so the quick tools may ask in it. */
    askable?: boolean
    /** The chat it was opened from. Its live session changes when the daemon restarts. */
    sectionId?: string
    /** The live session it was opened from, used until the chat's current one is known. */
    sessionId: string
    /** An object URL for a file this page still holds, such as a PDF just sent. */
    url?: string
  }
  title: string
  /** `file:` and the path or URL, so opening the same file again shows its tab. */
  toolId: string
}

/** The Recent page, a browser's new tab: the chat's files, to open one in its place. */
export interface RecentTab {
  recent: true
  title: string
  toolId: typeof RECENT_TAB
}

export const RECENT_TAB = 'recent'

const recentTab: RecentTab = { recent: true, title: 'Recent', toolId: RECENT_TAB }

export type SideTab = FileTab | RecentTab | Visual

export const isFileTab = (tab: SideTab): tab is FileTab => 'file' in tab

export const isRecentTab = (tab: SideTab): tab is RecentTab => tab.toolId === RECENT_TAB

export function fileTab(title: string, file: FileTab['file']): FileTab {
  const target = file.path ?? file.url ?? title
  // Peer-thread tabs coexist with an underlying chat's tabs; scope them so a
  // peer file link never activates the owner chat's tab and its quick tools.
  const scope = file.askable === false ? `${file.sectionId ?? file.sessionId}:` : ''

  return { file, title, toolId: `file:${scope}${target}` }
}

export interface VisualsState {
  /** The tab shown, by the call that drew it or the file's id. */
  active: null | string
  activate: (toolId: string) => void
  /** Closes one tab; the panel closes with the last one. */
  close: (toolId: string) => void
  closeAll: () => void
  /** Puts the bot's details on top of the side panel; the tabs stay open beneath. */
  hide: () => void
  /** Opens a visual or a file in a new tab, or shows its tab if it is open already. */
  open: (tab: FileTab | Visual) => void
  /** Opens a file from the Recent page, in the page's place, as a browser's new tab does. */
  openFromRecent: (tab: FileTab) => void
  /** Opens the Recent page, or shows it if it is open. */
  openRecent: () => void
  /** Puts the tabs back on top of the side panel. */
  show: () => void
  /** Whether the tabs are on top of the side panel, rather than the bot's details. */
  shown: boolean
  tabs: SideTab[]
}

export const useVisuals = create<VisualsState>()(set => ({
  active: null,
  shown: false,
  tabs: [],

  // Showing a tab puts the tabs on top, as when a comment chip names its file.
  activate(toolId) {
    set(state =>
      state.tabs.some(tab => tab.toolId === toolId) ? { active: toolId, shown: true } : state
    )
  },

  close(toolId) {
    set(state => {
      const index = state.tabs.findIndex(tab => tab.toolId === toolId)

      if (index < 0) {
        return state
      }

      const tabs = state.tabs.filter(tab => tab.toolId !== toolId)
      // Closing the shown tab shows its neighbour, as a browser does.
      const neighbour = tabs[Math.min(index, tabs.length - 1)]

      return {
        active: state.active === toolId ? (neighbour?.toolId ?? null) : state.active,
        shown: state.shown && tabs.length > 0,
        tabs
      }
    })
  },

  closeAll() {
    set({ active: null, shown: false, tabs: [] })
  },

  hide() {
    set({ shown: false })
  },

  open(tab) {
    set(state => ({
      active: tab.toolId,
      shown: true,
      tabs: state.tabs.some(item => item.toolId === tab.toolId) ? state.tabs : [...state.tabs, tab]
    }))
  },

  openFromRecent(tab) {
    set(state => {
      const open = state.tabs.some(item => item.toolId === tab.toolId)

      // A file open already is shown in its own tab, and the page closes.
      const tabs = open
        ? state.tabs.filter(item => !isRecentTab(item))
        : state.tabs.some(isRecentTab)
          ? state.tabs.map(item => (isRecentTab(item) ? tab : item))
          : [...state.tabs, tab]

      return { active: tab.toolId, shown: true, tabs }
    })
  },

  openRecent() {
    set(state => ({
      active: RECENT_TAB,
      shown: true,
      tabs: state.tabs.some(isRecentTab) ? state.tabs : [...state.tabs, recentTab]
    }))
  },

  show() {
    set(state => (state.tabs.length ? { shown: true } : state))
  }
}))

export const visualsActions = () => useVisuals.getState()
