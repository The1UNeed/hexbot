/**
 * The files opened beside each chat on this device, newest first, persisted
 * to localStorage so the Files page lists them after a reload. Keyed by the
 * chat's section id; only the chats opened most recently are kept.
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { type ChatFile, rememberOpened } from '../lib/recent-files'

/** How many chats keep their opened files. */
const CHATS = 50

// Stable empty value for selectors.
const NONE: ChatFile[] = []

export interface RecentFilesState {
  bySection: Record<string, ChatFile[]>
  /** Remembers a file opened beside a chat. */
  opened: (sectionId: string, file: Omit<ChatFile, 'at'>) => void
}

export const useRecentFiles = create<RecentFilesState>()(
  persist(
    set => ({
      bySection: {},

      opened(sectionId, file) {
        if (!file.path) {
          return
        }

        set(state => {
          const { [sectionId]: list = NONE, ...rest } = state.bySection
          const next = rememberOpened(list, { ...file, at: Date.now() })
          // The chat opened just now goes last, so the oldest ones fall off the front.
          const kept = Object.entries(rest).slice(-(CHATS - 1))

          return { bySection: { ...Object.fromEntries(kept), [sectionId]: next } }
        })
      }
    }),
    { name: 'hexbot.recent-files', version: 1 }
  )
)

/** The files opened beside a chat on this device, newest first. */
export const useOpenedFiles = (sectionId: null | string | undefined): ChatFile[] =>
  useRecentFiles(state => (sectionId ? (state.bySection[sectionId] ?? NONE) : NONE))

export const recentFilesActions = () => useRecentFiles.getState()
