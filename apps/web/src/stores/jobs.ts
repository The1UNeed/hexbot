/**
 * Each bot's scheduled jobs, by bot, loaded when its Jobs page opens and
 * refreshed when one changes or runs while it is loaded.
 */

import { create } from 'zustand'

import { jobsList } from '../lib/api'
import type { Job } from '../lib/jobs'

import { connectionRead } from './connection'

export interface JobsState {
  byBot: Record<string, Job[]>
  errors: Record<string, string>
  refresh: (bot: string) => Promise<void>
  /** Refresh the bots already loaded, or just `bot` when it is one of them. */
  refreshLoaded: (bot?: string) => Promise<void>
}

/** The latest list read by bot, so an older answer arriving last is dropped. */
const reads: Record<string, number> = {}

export const useJobs = create<JobsState>((set, get) => ({
  byBot: {},
  errors: {},

  async refresh(bot) {
    const read = (reads[bot] = (reads[bot] ?? 0) + 1)
    const connected = connectionRead()

    try {
      const { jobs } = await jobsList(bot)

      if (connected() && read === reads[bot]) {
        const { [bot]: _cleared, ...errors } = get().errors
        set(state => ({ byBot: { ...state.byBot, [bot]: jobs }, errors }))
      }
    } catch (error) {
      if (connected() && read === reads[bot]) {
        set(state => ({
          errors: {
            ...state.errors,
            [bot]: error instanceof Error ? error.message : String(error)
          }
        }))
      }
    }
  },

  async refreshLoaded(bot) {
    const loaded = Object.keys({ ...get().byBot, ...get().errors })

    await Promise.all(loaded.filter(name => !bot || name === bot).map(name => get().refresh(name)))
  }
}))
