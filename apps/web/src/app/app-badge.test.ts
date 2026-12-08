import { describe, expect, it } from 'vitest'

import type { Bot, Room, Section } from '../lib/types'

import { unreadTotal } from './app-badge'

const section = (bot: string, extra: Partial<Section> = {}) =>
  ({ archived_at: null, bot, done_at: null, id: `${bot}-chat`, purpose: null, ...extra }) as Section

const bot = (name: string, recent: Section[] = []) =>
  ({ name, sections_recent: recent }) as unknown as Bot

const room = (id: string, unread: number, extra: Partial<Room> = {}) =>
  ({ archived_at: null, id, members: [], unread_count: unread, ...extra }) as unknown as Room

const base = {
  bots: [bot('owl'), bot('fox')],
  eventsByRoom: {},
  rooms: [room('plans', 2)],
  sections: [
    section('owl', { done_at: 10, unread_count: 3 }),
    section('fox', { done_at: 11, unread_count: 1 })
  ],
  shownBot: null,
  shownRoom: null
}

describe('the number on the icon', () => {
  it('adds every unseen message in chats and rooms', () => {
    expect(unreadTotal(base)).toBe(6)
  })

  it('leaves out the chat and the room you are looking at', () => {
    expect(unreadTotal({ ...base, shownBot: 'owl' })).toBe(3)
    expect(unreadTotal({ ...base, shownRoom: 'plans' })).toBe(4)
  })

  it('leaves out read chats, threads between bots, check-ins, archived chats and archived rooms', () => {
    expect(
      unreadTotal({
        ...base,
        rooms: [room('plans', 2, { archived_at: 5 })],
        sections: [
          section('owl', { done_at: null, unread_count: 3 }),
          section('fox', { done_at: 11, id: 'checkins', purpose: 'checkins', unread_count: 4 }),
          section('fox', { archived_at: 9, done_at: 11, id: 'old', unread_count: 2 }),
          section('fox', { done_at: 11, id: 'thread', peer_bot: 'owl', unread_count: 5 })
        ]
      })
    ).toBe(0)
  })

  it('counts a chat the list has not loaded from the bot, and one from an older daemon as one', () => {
    expect(
      unreadTotal({
        ...base,
        bots: [bot('owl', [section('owl', { done_at: 10 })])],
        rooms: [],
        sections: []
      })
    ).toBe(1)
  })
})
