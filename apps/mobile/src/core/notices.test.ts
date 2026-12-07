import { beforeEach, describe, expect, it } from 'vitest'
import {
  noticeFor,
  noticeShown,
  remoteShows,
  resetNoticesForTests,
  SETTLE_MS,
  setOnScreen,
  settleFrom,
  settled
} from './notices'
import type { Bot, Room } from './types'

const owl = { name: 'owl', display_name: 'Owl' } as Bot
const quiet = { name: 'fox', display_name: 'Fox', notify: false } as Bot
const room = { id: 'r1', name: 'Plans', archived_at: null } as unknown as Room
const context = { bots: [owl, quiet], rooms: [room], open: null as string | null }
const reply = (payload: Record<string, unknown>) => ({
  type: 'message.complete' as const,
  session_id: 'live',
  payload: { chat: true, status: 'complete', bot: 'owl', section_id: 's1', text: '**All done.**\nMore', ...payload }
})

beforeEach(resetNoticesForTests)

describe('what pops up while the app is open', () => {
  it('a reply in a bot chat that is not on screen, with its name and words as one plain line', () => {
    expect(noticeFor(reply({}), context)).toEqual({ title: 'Owl', body: 'All done. More', section: 's1' })
    expect(noticeFor(reply({}), { ...context, open: 's1' })).toBeNull()
    expect(noticeFor(reply({ chat: false }), context)).toBeNull()
    expect(noticeFor(reply({ status: 'error', error: 'boom' }), context)).toBeNull()
    expect(noticeFor(reply({ bot: 'fox' }), context)).toBeNull()
    expect(noticeFor(reply({ text: '' }), context)?.body).toBe('Finished.')
    expect(noticeFor(reply({ text: 'x'.repeat(400) }), context)?.body).toHaveLength(300)
  })
  it('a heartbeat message, and a bot speaking in a room that is not on screen', () => {
    const heartbeat = {
      type: 'hexbot.heartbeat.message' as const,
      payload: { bot: 'owl', section_id: 's1', text: 'Your flight moved.' }
    }
    expect(noticeFor(heartbeat, context)).toEqual({ title: 'Owl', body: 'Your flight moved.', section: 's1' })
    const said = (kind: string, room_id = 'r1') => ({
      type: 'hexbot.rooms.event' as const,
      payload: { room_id, event: { kind, actor_kind: 'bot', actor_id: 'owl', seq: 3, payload: { text: 'Plan ready' } } }
    })
    expect(noticeFor(said('message.bot'), context)).toEqual({ title: 'Owl in Plans', body: 'Plan ready', room: 'r1' })
    expect(noticeFor(said('message.bot'), { ...context, open: 'r1' })).toBeNull()
    expect(noticeFor(said('message.user'), context)).toBeNull()
    expect(noticeFor(said('turn.started'), context)).toBeNull()
    expect(noticeFor(said('message.bot', 'gone'), context)).toBeNull()
  })
})

describe('the push that follows', () => {
  it('stays quiet for a chat a notice just told of, or the chat on screen', () => {
    expect(remoteShows('s1', 1000)).toBe(true)
    noticeShown('s1', 1000)
    expect(remoteShows('s1', 5000)).toBe(false)
    // One push only: a card's push that follows in the same chat shows.
    expect(remoteShows('s1', 6000)).toBe(true)
    noticeShown('s1', 10_000)
    expect(remoteShows('s1', 10_000 + 3 * 60_000)).toBe(true)
    setOnScreen('s2')
    expect(remoteShows('s2', 1000)).toBe(false)
    expect(remoteShows(undefined, 1000)).toBe(true)
  })
  it('lets missed events replay quietly after the app comes back', () => {
    settleFrom(10_000)
    expect(settled(10_000 + SETTLE_MS - 1)).toBe(false)
    expect(settled(10_000 + SETTLE_MS)).toBe(true)
  })
})
