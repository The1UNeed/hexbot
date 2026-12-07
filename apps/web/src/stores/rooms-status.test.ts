import { routeEvent } from '../lib/events'
import { setActiveRpc } from '../lib/rpc'
import type { Room, RoomEvent } from '../lib/types'

import { roomFailure, roomStatus, roomUnread, roomUnreadCount, useRooms } from './rooms'

const event = (seq: number, kind: RoomEvent['kind'], payload: RoomEvent['payload'] = {}) =>
  ({
    actor_id: 'writer',
    actor_kind: 'bot',
    created_at: seq,
    kind,
    payload,
    room_id: 'r',
    seq
  }) as RoomEvent

describe('room status', () => {
  it('is working with a live turn, needs you after a tag, stopped after a failed turn', () => {
    const turn = { bot: 'writer', live_session_id: 'l', room_id: 'r', status: 'running' }
    expect(roomStatus([event(1, 'waiting.human')], { writer: turn })).toBe('working')
    expect(roomStatus([event(1, 'waiting.human')], {})).toBe('needs_you')
    expect(roomStatus([event(1, 'turn.failed', { error: 'Network down' })], undefined)).toBe(
      'stopped'
    )
    expect(roomStatus([event(1, 'message.bot', { text: 'hi' })], {})).toBe('idle')
    expect(roomFailure([event(1, 'turn.failed', { error: 'Network down' })])).toBe('Network down')
    expect(roomFailure([event(1, 'turn.failed')])).toBe('The turn did not finish.')
    expect(roomFailure([event(1, 'message.bot')])).toBeNull()
  })
})

describe('the unread count of a room', () => {
  const room = (unread: number, read = 1) =>
    ({
      id: 'r',
      members: [{ last_read_seq: read, member_id: 'me', member_kind: 'human' }],
      unread_count: unread
    }) as unknown as Room

  it('takes the daemon count until events held here show more, and never counts your own', () => {
    // Nothing held yet: the list's count.
    expect(roomUnreadCount(room(3), [], 'me')).toBe(3)
    const mine = { ...event(2, 'message.user'), actor_id: 'me', actor_kind: 'human' } as RoomEvent
    expect(roomUnreadCount(room(0), [mine], 'me')).toBe(0)

    const theirs = {
      ...event(3, 'message.user'),
      actor_id: 'bob',
      actor_kind: 'human'
    } as RoomEvent

    expect(
      roomUnreadCount(
        room(1),
        [event(1, 'message.bot'), mine, theirs, event(4, 'message.bot')],
        'me'
      )
    ).toBe(2)
  })

  it('adds a message that arrives to the daemon count, once', () => {
    useRooms.setState({ byId: { r: room(5) }, eventsByRoom: {}, liveTurnsByRoom: {}, order: ['r'] })
    useRooms.getState().handleEvent('r', event(9, 'message.bot'))
    useRooms.getState().handleEvent('r', event(9, 'message.bot'))
    const held = useRooms.getState()
    expect(roomUnreadCount(held.byId.r!, held.eventsByRoom.r ?? [], 'me')).toBe(6)
  })

  it('does not add a message the daemon count already covers', () => {
    const counted = { ...room(1), unread_seq: 9 }
    useRooms.setState({ byId: { r: counted }, eventsByRoom: {}, liveTurnsByRoom: {}, order: ['r'] })
    useRooms.getState().handleEvent('r', event(9, 'message.bot'))
    expect(useRooms.getState().byId.r?.unread_count).toBe(1)
    useRooms.getState().handleEvent('r', event(10, 'message.bot'))
    expect(useRooms.getState().byId.r).toMatchObject({ unread_count: 2, unread_seq: 10 })
  })
})

describe('removing the last member', () => {
  it('drops the room the daemon deleted and reports it', async () => {
    const room = { id: 'r', members: [], name: 'Lab' } as unknown as Room
    useRooms.setState({
      byId: { r: room },
      eventsByRoom: { r: [event(1, 'message.user')] },
      liveTurnsByRoom: {},
      order: ['r']
    })
    setActiveRpc({
      call: vi.fn((method: string) =>
        method === 'hexbot.rooms.remove_member'
          ? Promise.resolve({ room: { ...room, deleted: true } })
          : Promise.reject(new Error(`unexpected ${method}`))
      )
    } as never)

    await expect(useRooms.getState().removeMember('r', 'scout', false)).resolves.toBe(true)
    expect(useRooms.getState().byId.r).toBeUndefined()
    expect(useRooms.getState().order).toEqual([])
    expect(useRooms.getState().eventsByRoom.r).toBeUndefined()
  })
})

describe('a rooms.changed event for a deleted room', () => {
  it('drops the room instead of refetching it', () => {
    const room = { id: 'r', members: [], name: 'Lab' } as unknown as Room
    useRooms.setState({ byId: { r: room }, eventsByRoom: {}, liveTurnsByRoom: {}, order: ['r'] })
    const call = vi.fn(() => Promise.reject(new Error('should not be called')))
    setActiveRpc({ call } as never)
    routeEvent({ payload: { deleted: true, id: 'r' }, type: 'hexbot.rooms.changed' } as never)
    expect(useRooms.getState().byId.r).toBeUndefined()
    expect(call).not.toHaveBeenCalled()
  })
})

describe('room unread', () => {
  const shared = {
    members: [
      { member_id: 'alice', member_kind: 'human', last_read_seq: 10, left_at: null },
      { member_id: 'bob', member_kind: 'human', last_read_seq: 3, left_at: null }
    ]
  } as Room

  it('uses the current person regardless of member order', () => {
    expect(roomUnread(shared, [event(8, 'message.bot')], 'bob')).toBe(true)
    expect(
      roomUnread(
        { ...shared, members: [...shared.members].reverse() },
        [event(8, 'message.bot')],
        'bob'
      )
    ).toBe(true)
    expect(roomUnread(shared, [event(8, 'message.bot')], 'alice')).toBe(false)
  })

  it('keeps the first human read position without user accounts', () => {
    expect(roomUnread(shared, [event(8, 'message.bot')])).toBe(false)
    expect(roomUnread(shared, [event(11, 'message.bot')])).toBe(true)
  })
})
