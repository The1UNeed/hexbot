/** What the desktop and the phone both say about a bot in WeChat. */

import type { WeChatStatus } from './types'

export const wechatAbout = (name: string) =>
  `Talk to ${name} in WeChat. What you write there is in the same chat as here.`

export const WECHAT_OWNER_NOTE =
  'Scan it with your own WeChat: whoever scans it talks to this bot as you.'

export const wechatConnectedNote = (name: string) =>
  `Write to ${name} first: a bot can't start a conversation in WeChat. Approvals stay in Hexbot, and so do files ${name} makes.`

export const wechatDisconnectDetail = (name: string) =>
  `${name} stops answering in WeChat and its sign-in is deleted. What you said stays in your chat.`

/** The connection's state, in words. */
export function wechatState(wechat: WeChatStatus): string {
  switch (wechat.status) {
    case 'online':
      return 'Online in WeChat'

    case 'error':
      return wechat.error ?? 'Not connected'

    default:
      return 'Connecting'
  }
}
