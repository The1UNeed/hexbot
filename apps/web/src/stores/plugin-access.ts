/**
 * Settings, Plugins as a table: the changes that wait for review, the last
 * ones applied (for Undo), and what the page has open. The grants themselves
 * stay in the plugins store; applying sends one `hexbot.plugins.set_bots` per
 * plugin and reads the list again.
 */

import { create } from 'zustand'

import { pluginsList, pluginsSetBots } from '../lib/api'
import { type Flip, grantKey, notUndone, reversed, sendFlips, type Staged } from '../lib/plugin-access'
import { pluginRows } from '../lib/plugin-rows'
import type { AccountProvider, Plugin, PluginKind } from '../lib/types'

import { connectionRead, useConnection } from './connection'
import { usePlugins } from './plugins'

/** Where the page that adds a plugin stands. */
export type AddStep =
  /** Choosing what to add. */
  | { at: 'pick'; query?: string }
  /** Choosing which of an account's connectors to connect. */
  | { at: 'services'; chosen?: string[]; provider: AccountProvider }
  /** Signing in for them; `again` renews a sign-in that stopped working. */
  | { again: boolean; at: 'sign-in'; provider: AccountProvider; services: string[] }
  | { at: 'server' }
  | { at: 'skill' }
  /** Choosing the bots that get what was just connected, or `added` as a server or a skill is. */
  | { added?: boolean; at: 'give'; keys: string[]; note?: string }

export interface PluginAccessState {
  /** The page that adds a plugin, while it is open. */
  adding: AddStep | null
  /** Sends `flips`, the staged changes as reviewed. What a plugin refuses stays staged, with the reason in `error`. */
  apply: (text: string, flips: Flip[]) => Promise<void>
  /** The bot whose page is open. */
  bot: null | string
  busy: boolean
  discard: () => void
  error: null | string
  /** Columns that just arrived: brought into view and lit for a moment. */
  arrived: string[]
  /** What the last apply changed, so Undo puts back exactly that. */
  last: { flips: Flip[]; text: string } | null
  /**
   * The grants as they were before the last apply. Rows stay grouped by them,
   * so a row does not move from under the pointer; `regroup` lets them go.
   */
  pinned: null | Plugin[]
  regroup: () => void
  /** Forget everything: another daemon has other plugins and bots. */
  reset: () => void
  reviewing: boolean
  setAdding: (adding: AddStep | null) => void
  setBot: (bot: null | string) => void
  setArrived: (arrived: string[]) => void
  setReviewing: (reviewing: boolean) => void
  /** Opens a plugin's own window: its connection, its test, its skills. */
  setSheet: (sheet: null | string) => void
  setStaged: (staged: Staged) => void
  /** The plugin whose window is open, as a column key. */
  sheet: null | string
  staged: Staged
  undo: () => Promise<void>
}

/** Sends `flips` to the daemon this page is on, each plugin from the list as it is read then. */
const send = (flips: Flip[], current: () => boolean) =>
  sendFlips(flips, {
    current,
    read: async () => pluginRows(await pluginsList()),
    write: (plugin, bots) => pluginsSetBots(plugin.kind as PluginKind, plugin.id, bots)
  })

export const usePluginAccess = create<PluginAccessState>((set, get) => ({
  adding: null,
  bot: null,
  busy: false,
  error: null,
  arrived: [],
  last: null,
  pinned: null,
  reviewing: false,
  sheet: null,
  staged: {},

  async apply(text, flips) {
    const current = connectionRead()

    if (!flips.length || get().busy) {
      return
    }

    set({ busy: true, error: null })

    const before = usePlugins.getState().plugins
    const { done, failed, needed } = await send(flips, current)

    await usePlugins.getState().refresh()

    if (!current()) {
      set({ busy: false })

      return
    }

    // What a plugin refused stays staged, so nothing asked for is lost.
    const left = needed.filter(flip => !done.includes(flip))

    set(state => ({
      busy: false,
      error: failed.length ? failed.join(' ') : null,
      // Nothing applied: the Undo of the apply before it stays.
      last: done.length ? { flips: done, text: failed.length ? 'some of the changes' : text } : state.last,
      pinned: state.pinned ?? before,
      reviewing: false,
      staged: Object.fromEntries(left.map(flip => [grantKey(flip.bot, flip.key), flip.on]))
    }))
  },

  discard() {
    set({ error: null, staged: {} })
  },

  regroup() {
    set({ pinned: null })
  },

  reset() {
    set({
      adding: null,
      bot: null,
      busy: false,
      error: null,
      arrived: [],
      last: null,
      pinned: null,
      reviewing: false,
      sheet: null,
      staged: {}
    })
  },

  setAdding(adding) {
    set({ adding })
  },

  setBot(bot) {
    set({ bot })
  },

  setArrived(arrived) {
    set({ arrived })
  },

  setReviewing(reviewing) {
    set({ reviewing })
  },

  setSheet(sheet) {
    set({ sheet })
  },

  setStaged(staged) {
    set({ error: null, staged })
  },

  async undo() {
    const last = get().last

    if (!last || get().busy) {
      return
    }

    const current = connectionRead()

    set({ busy: true, error: null })

    // What is already back, as when someone put it back elsewhere, is not sent.
    const { done, failed, needed } = await send(reversed(last.flips), current)

    await usePlugins.getState().refresh()

    // What a plugin refused to put back keeps its Undo, to try again.
    const left = reversed(notUndone(needed, done))

    set(
      current()
        ? {
            busy: false,
            error: failed.length ? failed.join(' ') : null,
            last: left.length ? { ...last, flips: left } : null
          }
        : { busy: false }
    )
  }
}))

// Another daemon has other plugins and bots: what waits for one is never
// applied to another, whether or not the page is open when it changes.
useConnection.subscribe((next, previous) => {
  if (next.target !== previous.target || next.epoch !== previous.epoch) {
    usePluginAccess.getState().reset()
  }
})
