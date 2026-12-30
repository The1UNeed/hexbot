import { beforeEach, describe, expect, it } from 'vitest'
import type { GatewayEvent } from '@hermes/shared'
import {
  noticeFor,
  noticeShown,
  noteSeen,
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
  payload: {
    chat: true,
    status: 'complete',
    bot: 'owl',
    section_id: 's1',
    text: '**All done.**\nMore',
    ...payload
  }
})

beforeEach(resetNoticesForTests)

describe('what pops up while the app is open', () => {
  it('a reply in a bot chat that is not on screen, with its name and words as one plain line', () => {
    expect(noticeFor(reply({}), context)).toEqual({
      bot: 'owl',
      title: 'Owl',
      kind: 'message',
      body: 'All done. More',
      section: 's1'
    })
    expect(noticeFor(reply({}), { ...context, open: 's1' })).toBeNull()
    expect(noticeFor(reply({ chat: false }), context)).toBeNull()
    expect(noticeFor(reply({ status: 'error', error: 'boom' }), context)).toBeNull()
    expect(noticeFor(reply({ bot: 'fox' }), context)).toBeNull()
    expect(noticeFor(reply({ text: '' }), context)?.body).toBe('Finished.')
    expect(noticeFor(reply({ text: 'x'.repeat(400) }), context)?.body).toHaveLength(300)
  })
  it('alerts for another bot while you chat, including questions, approvals and failures', () => {
    const elsewhere = { ...context, open: 's2' }
    const payload = { bot: 'owl', section_id: 's1', request_id: 'id', notice_id: 'card' }
    expect(noticeFor(reply({ notification: 'done' }), elsewhere)?.kind).toBe('done')
    expect(noticeFor(reply({ interrupted: true }), elsewhere)).toBeNull()
    for (const type of ['approval.request', 'clarify.request']) {
      expect(noticeFor({ type, payload }, elsewhere)).toMatchObject({ section: 's1', kind: 'ask', id: 'card' })
      expect(noticeFor({ type, payload }, { ...context, open: 's1' })).toBeNull()
      expect(noticeFor({ type, payload: { ...payload, bot: 'fox' } }, elsewhere)).toBeNull()
    }
    expect(noticeFor({ type: 'hexbot.bots.incident', payload: { ...payload, incident: { text: 'Failed' } } }, elsewhere)?.kind).toBe('stopped')
  })
  it('a heartbeat message, and a bot speaking in a room that is not on screen', () => {
    const heartbeat = {
      type: 'hexbot.heartbeat.message' as const,
      payload: { bot: 'owl', section_id: 's1', text: 'Your flight moved.' }
    }
    expect(noticeFor(heartbeat, context)).toEqual({
      bot: 'owl',
      title: 'Owl',
      kind: 'message',
      body: 'Your flight moved.',
      section: 's1'
    })
    const said = (kind: string, room_id = 'r1', notification?: string) => ({
      type: 'hexbot.rooms.event' as const,
      payload: {
        room_id,
        event: { kind, actor_kind: 'bot', actor_id: 'owl', seq: 3, payload: { text: 'Plan ready', notification } }
      }
    })
    expect(noticeFor(said('message.bot'), context)).toEqual({
      bot: 'owl',
      title: 'Owl in Plans',
      kind: 'message',
      id: 'room-3',
      body: 'Plan ready',
      room: 'r1'
    })
    expect(noticeFor(said('message.bot'), { ...context, open: 'r1' })).toBeNull()
    expect(noticeFor(said('message.bot', 'r1', 'done'), context)?.kind).toBe('done')
    expect(noticeFor(said('turn.failed', 'r1', 'stopped'), context)?.kind).toBe('stopped')
    expect(noticeFor(said('turn.failed', 'r1', 'none'), context)).toBeNull()
    expect(noticeFor(said('message.user'), context)).toBeNull()
    expect(noticeFor(said('turn.started'), context)).toBeNull()
    expect(noticeFor(said('message.bot', 'gone'), context)).toBeNull()
  })
  it('no room notice when a bot asks another bot; one when it tags a person', () => {
    const members = ['owl', 'fox'].map(member_id => ({
      member_id,
      member_kind: 'bot',
      left_at: null
    }))
    const plans = {
      ...room,
      members: [...members, { member_id: 'alice', member_kind: 'human', left_at: null }]
    } as Room
    const said = (text: string) => ({
      type: 'hexbot.rooms.event' as const,
      payload: {
        room_id: 'r1',
        event: {
          kind: 'message.bot',
          actor_kind: 'bot',
          actor_id: 'owl',
          seq: 3,
          payload: { text }
        }
      }
    })
    const at = { ...context, rooms: [plans] }
    expect(noticeFor(said('@fox do you know the date?'), at)).toBeNull()
    // An older daemon that waits on you for it after all: the notice shows then.
    const waited = (trigger: number) => ({
      type: 'hexbot.rooms.event' as const,
      payload: {
        room_id: 'r1',
        event: {
          kind: 'waiting.human',
          actor_kind: 'bot',
          actor_id: 'owl',
          seq: 4,
          payload: { trigger_seq: trigger }
        }
      }
    })
    // A second bot-to-bot reply in the same turn keeps the first one's notice.
    const second = said('@fox what about Friday?')
    second.payload.event.seq = 5
    expect(noticeFor(second, at)).toBeNull()
    expect(noticeFor(waited(2), at)).toBeNull()
    expect(noticeFor(waited(3), at)).toEqual({
      bot: 'owl',
      title: 'Owl in Plans',
      kind: 'ask',
      id: 'room-3',
      body: '@fox do you know the date?',
      room: 'r1'
    })
    expect(noticeFor(waited(3), at)).toBeNull()
    expect(noticeFor(said('@fox and @user, which date?'), at)?.room).toBe('r1')
    expect(noticeFor(said('@Alice which date?'), at)?.room).toBe('r1')
    expect(noticeFor(said('@owl here: done.'), at)?.room).toBe('r1')
    expect(noticeFor(said('Plan ready'), at)?.room).toBe('r1')
    // Read as the daemon reads it: both handles count.
    expect(noticeFor(said('@fox/@alice, which date?'), at)?.room).toBe('r1')
    // The owner of a one-person install is member local, called by name.
    const local = {
      ...plans,
      members: [
        ...members,
        { member_id: 'local', member_kind: 'human', display_name: 'Sam', left_at: null }
      ]
    } as Room
    expect(
      noticeFor(said('@fox and @sam, which date?'), { ...context, rooms: [local] })?.room
    ).toBe('r1')
    // A bot here keeps its handle, even one that is a person's id.
    const clash = {
      ...local,
      members: [...local.members!, { member_id: 'local', member_kind: 'bot', left_at: null }]
    } as Room
    expect(noticeFor(said('@local which date?'), { ...context, rooms: [clash] })).toBeNull()
    expect(noticeFor(said('@sam which date?'), { ...context, rooms: [clash] })?.room).toBe('r1')
    // A name with a vowel mark is one handle, as the daemon reads it.
    const ram = {
      ...plans,
      members: [
        ...members,
        { member_id: 'local', member_kind: 'human', display_name: 'राम', left_at: null }
      ]
    } as Room
    expect(noticeFor(said('@fox and @राम, which date?'), { ...context, rooms: [ram] })?.room).toBe(
      'r1'
    )
    // A bot the question tool asked answers, whoever the words tag.
    const routed = said('@fox, what did @alice decide?')
    routed.payload.event.payload = { text: '@fox, what did @alice decide?', to: ['fox'] } as never
    expect(noticeFor(routed, at)).toBeNull()
  })
})

describe('the push that follows', () => {
  it('stays quiet for a chat a notice just told of, or the chat on screen', () => {
    expect(remoteShows({ section: 's1' }, 1000)).toBe(true)
    noticeShown('s1', 1000)
    expect(remoteShows({ section: 's1' }, 5000)).toBe(false)
    // One push only: a card's push that follows in the same chat shows.
    expect(remoteShows({ section: 's1' }, 6000)).toBe(true)
    noticeShown('s1', 10_000)
    expect(remoteShows({ section: 's1' }, 10_000 + 3 * 60_000)).toBe(true)
    setOnScreen('s2')
    expect(remoteShows({ section: 's2' }, 1000)).toBe(false)
    expect(remoteShows({}, 1000)).toBe(true)
    setOnScreen('s2', 'first')
    expect(remoteShows({ section: 's2', device: 'second', notice: 'reply' })).toBe(true)
    expect(remoteShows({ section: 's2', device: 'first', notice: 'reply' })).toBe(false)
  })
  it('stays quiet for the push half a minute after a wait you saw, and only that one', () => {
    const roomEvent = (kind: string, seq: number, trigger?: number) =>
      ({
        payload: {
          event: { actor_id: 'owl', kind, payload: trigger ? { trigger_seq: trigger } : {}, seq },
          room_id: 'r1'
        },
        type: 'hexbot.rooms.event'
      }) as unknown as GatewayEvent
    const notice = { body: 'Hi', room: 'r1', title: 'Owl in Plans' }
    // A room's ordinary message quiets nothing: a card's push there still shows.
    noteSeen(roomEvent('message.bot', 1), notice, 1000)
    expect(remoteShows({ room: 'r1' }, 20_000)).toBe(true)
    noteSeen(roomEvent('waiting.human', 2, 1), null, 30_000)
    // Another chat's notice meanwhile forgets nothing.
    noteSeen(
      { payload: {}, type: 'message.complete' } as GatewayEvent,
      { body: 'Done', section: 's9', title: 'Fox' },
      52_000
    )
    expect(remoteShows({ room: 'r1' }, 61_000)).toBe(false)
    // One push only: a later question in the same room shows.
    expect(remoteShows({ room: 'r1' }, 70_000)).toBe(true)
    // An answer ends the wait's quiet: a card's push that follows still shows.
    noteSeen(roomEvent('message.bot', 3), notice, 99_000)
    noteSeen(roomEvent('waiting.human', 4, 3), null, 100_000)
    noteSeen(roomEvent('message.user', 5), null, 105_000)
    expect(remoteShows({ room: 'r1' }, 138_000)).toBe(true)
    // Back from the background, a wait may have been answered unseen: its room's push shows.
    noteSeen(roomEvent('message.bot', 6), notice, 199_000)
    noteSeen(roomEvent('waiting.human', 7, 6), null, 200_000)
    settleFrom(210_000)
    expect(remoteShows({ room: 'r1' }, 230_000)).toBe(true)
    // A wait for a message you never saw (it replayed while the app settled) quiets nothing.
    noteSeen(roomEvent('waiting.human', 9, 8), null, 300_000)
    expect(remoteShows({ room: 'r1' }, 330_000)).toBe(true)
    // Another bot speaking after the question you saw: its wait still quiets the push.
    noteSeen(roomEvent('message.bot', 12), notice, 500_000)
    noteSeen(roomEvent('message.bot', 13), notice, 510_000)
    noteSeen(roomEvent('waiting.human', 14, 12), null, 520_000)
    expect(remoteShows({ room: 'r1' }, 550_000)).toBe(false)
    // In the open room, the message you saw counts as seen.
    setOnScreen('r1')
    noteSeen(roomEvent('message.bot', 10), null, 400_000)
    noteSeen(roomEvent('waiting.human', 11, 10), null, 400_000)
    setOnScreen(null)
    expect(remoteShows({ room: 'r1' }, 430_000)).toBe(false)
    setOnScreen('r2')
    expect(remoteShows({ room: 'r2' }, 1000)).toBe(false)
  })
  it('lets missed events replay quietly after the app comes back', () => {
    settleFrom(10_000)
    expect(settled(10_000 + SETTLE_MS - 1)).toBe(false)
    expect(settled(10_000 + SETTLE_MS)).toBe(true)
  })
})
