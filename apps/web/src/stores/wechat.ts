/**
 * Each bot's WeChat, by bot: loaded when its WeChat tab opens and refreshed on
 * `hexbot.wechat.changed` once loaded.
 */

import { create } from 'zustand'

import { wechatCancel, wechatConnect, wechatDisconnect, wechatGet, wechatVerify } from '../lib/api'
import type { WeChatState } from '../lib/types'

export interface WeChatStore {
  /** Missing: not loaded. */
  byBot: Record<string, WeChatState>
  errors: Record<string, string>
  /** Show a QR code to scan. */
  connect: (bot: string) => Promise<void>
  /** The digits WeChat shows on the phone. */
  verify: (bot: string, code: string) => Promise<void>
  cancel: (bot: string) => Promise<void>
  disconnect: (bot: string) => Promise<void>
  refresh: (bot: string) => Promise<void>
  /** Refresh the bots already loaded, or just `bot` when it is one of them. */
  refreshLoaded: (bot?: string) => Promise<void>
}

/** The latest read by bot, so an older answer arriving last is dropped. */
const reads: Record<string, number> = {}

export const useWeChat = create<WeChatStore>((set, get) => {
  const take = async (bot: string, answer: Promise<WeChatState>) => {
    const read = (reads[bot] = (reads[bot] ?? 0) + 1)
    const state = await answer

    if (read === reads[bot]) {
      const { [bot]: _cleared, ...errors } = get().errors

      set(all => ({ byBot: { ...all.byBot, [bot]: state }, errors }))
    }
  }

  return {
    byBot: {},
    errors: {},

    refresh: bot =>
      take(bot, wechatGet(bot)).catch(error =>
        set(state => ({
          errors: { ...state.errors, [bot]: error instanceof Error ? error.message : String(error) }
        }))
      ),

    async refreshLoaded(bot) {
      const loaded = Object.keys({ ...get().byBot, ...get().errors })

      await Promise.all(
        loaded.filter(name => !bot || name === bot).map(name => get().refresh(name))
      )
    },

    connect: bot => take(bot, wechatConnect(bot)),
    verify: (bot, code) => take(bot, wechatVerify(bot, code)),
    cancel: bot => take(bot, wechatCancel(bot)),
    disconnect: bot => take(bot, wechatDisconnect(bot))
  }
})
