import type { GatewayEvent } from '@hermes/shared'

import { useBots } from '../stores/bots'
import { useMe } from '../stores/me'
import { useRooms } from '../stores/rooms'
import { useSections } from '../stores/sections'
import {
  emptyTranscript,
  releaseHeartbeatMessages,
  resetTranscriptEffects,
  setTranscriptEffects,
  useTranscripts
} from '../stores/transcripts'
import fixtures from '../test/fixtures/streaming-turn.json'

import { ROOM_WAIT_SETTLE_MS, routeEvent } from './events'
import { OPEN_SECTION_EVENT } from './notify'
import type { Bot, Section } from './types'

const incident = (overrides: Record<string, unknown> = {}): GatewayEvent =>
  ({
    payload: {
      bot: 'scout',
      incident: {
        connector: 'notion',
        id: 'inc-1',
        kind: 'connector_error',
        text: 'Token expired'
      },
      section_id: 'section-1',
      session_id: 'section-1',
      ...overrides
    },
    type: 'hexbot.bots.incident'
  }) as unknown as GatewayEvent

describe('event routing', () => {
  beforeEach(() => {
    useTranscripts.setState({ bySession: {} })
    setTranscriptEffects({ ackApproval: vi.fn(), notify: vi.fn(), touchSection: vi.fn() })
  })
  afterEach(resetTranscriptEffects)
  it('routes a recorded streaming turn in order', () => {
    for (const event of fixtures) {
      routeEvent(event as GatewayEvent)
    }

    // The approval card closes the first bubble; the words after it start a new one.
    const transcript = useTranscripts.getState().bySession['live-1']!
    expect(transcript.messages.map(message => message.text)).toEqual(['Checking ', 'done.'])
    expect(transcript.messages[0]?.toolCalls.map(call => call.status)).toEqual(['ok', 'ok'])
    expect(transcript.messages[1]?.streaming).toBe(false)
    expect(transcript.approvals[0]?.requestId).toBe('approval-1')
    expect(transcript.usage?.total_tokens).toBe(12)
  })

  describe('a finished reply', () => {
    const complete = (payload: Record<string, unknown>) =>
      routeEvent({
        payload: {
          bot: 'owl',
          chat: true,
          section_id: 'chat',
          status: 'complete',
          text: ' Friday it is. ',
          ...payload
        },
        session_id: 'live-owl',
        type: 'message.complete'
      } as unknown as GatewayEvent)

    let notify: ReturnType<typeof vi.fn<(input: unknown) => void>>
    beforeEach(() => {
      notify = vi.fn<(input: unknown) => void>()
      setTranscriptEffects({ notify })
      useBots.setState({ byName: { owl: { display_name: 'Owl', name: 'owl' } as Bot } })
    })

    it('notifies about a bot’s chat, open on this page or not', () => {
      // No transcript for live-owl: the chat was never opened here.
      complete({})
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        body: 'Friday it is.',
        kind: 'message',
        sectionId: 'chat',
        title: 'Owl'
      })
    })

    it('uses one completion sound for tool work, and stays quiet for partial or interrupted turns', () => {
      complete({ partial: true })
      complete({ interrupted: true })
      complete({ notification: 'done' })
      expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'done' }))
    })

    it('says it finished when the reply has no words', () => {
      complete({ text: '' })
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: 'Finished.' }))
    })

    it.each([
      ['a thread, a job or a summary', { chat: false }],
      [
        'a failed turn, which has its Stopped notification',
        { error: 'Model failed', status: 'error' }
      ],
      ['a stopped turn', { error: 'The turn was interrupted', status: 'error' }]
    ])('stays quiet about %s', (_, payload) => {
      complete(payload)
      expect(notify).not.toHaveBeenCalled()
    })

    describe('from a daemon that does not say which chat', () => {
      const older = { bot: undefined, chat: undefined, section_id: undefined }

      const open = (section: Partial<Section>) => {
        useSections.setState({
          byId: { chat: { bot: 'owl', id: 'chat', ...section } as Section }
        })
        useTranscripts.setState({ bySession: { 'live-owl': emptyTranscript('live-owl', 'chat') } })
      }

      it('notifies about the session’s chat', () => {
        open({})
        complete(older)
        expect(notify).toHaveBeenCalledExactlyOnceWith({
          body: 'Friday it is.',
          kind: 'message',
          sectionId: 'chat',
          title: 'Owl'
        })
      })

      it.each([
        ['a thread', { peer_bot: 'fox' }],
        ['a job or Check-ins', { purpose: 'checkins' }],
        ['an archived conversation', { archived_at: 1 }]
      ])('stays quiet about %s', (_, section) => {
        open(section as Partial<Section>)
        complete(older)
        expect(notify).not.toHaveBeenCalled()
      })

      it('stays quiet about a session this page never opened', () => {
        complete(older)
        expect(notify).not.toHaveBeenCalled()
      })
    })

    it('stays quiet when the bot’s Notify me is off', () => {
      useBots.setState({
        byName: { owl: { display_name: 'Owl', name: 'owl', notify: false } as Bot }
      })
      complete({})
      expect(notify).not.toHaveBeenCalled()
    })
  })

  it('reads a chat again once a dream report closed it', () => {
    useSections.setState({ liveSessionId: { chat: 'live-9', other: 'live-8' } })
    useTranscripts.setState({
      bySession: { 'live-8': emptyTranscript('live-8'), 'live-9': emptyTranscript('live-9') }
    })

    const changed = (payload: Record<string, unknown>) =>
      routeEvent({ payload, type: 'hexbot.sections.changed' } as unknown as GatewayEvent, {
        refreshBots: vi.fn(),
        refreshSections: vi.fn()
      })

    changed({ bot: 'scout', id: 'chat', reload: false })
    expect(useSections.getState().liveSessionId).toEqual({ chat: 'live-9', other: 'live-8' })

    changed({ bot: 'scout', id: 'chat', reload: true })
    expect(useSections.getState().liveSessionId).toEqual({ other: 'live-8' })
    expect(Object.keys(useTranscripts.getState().bySession)).toEqual(['live-8'])
  })

  it('keeps the context meter from session.usage beside the totals', () => {
    const context = { compact_at: 183_616, compacting: false, tokens: 41_000, window: 200_000 }

    routeEvent({
      payload: { context, usage: { total_tokens: 12 } },
      session_id: 'live-3',
      type: 'session.usage'
    } as unknown as GatewayEvent)

    const transcript = useTranscripts.getState().bySession['live-3']!
    expect(transcript.usage?.total_tokens).toBe(12)
    expect(transcript.context).toEqual(context)

    // An older daemon sends no context; the meter stays as it was.
    routeEvent({
      payload: { usage: { total_tokens: 20 } },
      session_id: 'live-3',
      type: 'session.usage'
    } as unknown as GatewayEvent)
    expect(useTranscripts.getState().bySession['live-3']!.context).toEqual(context)

    // Reports carry a sequence number; one that arrives after a newer report
    // (a compaction's start measured slower than its end) is dropped.
    const ended = { ...context, compacting: false, recounting: true, seq: 8, tokens: null }
    const started = { ...context, compacting: true, seq: 7 }

    for (const report of [ended, started]) {
      routeEvent({
        payload: { context: report, usage: {} },
        session_id: 'live-3',
        type: 'session.usage'
      } as unknown as GatewayEvent)
    }

    expect(useTranscripts.getState().bySession['live-3']!.context).toEqual(ended)

    routeEvent({
      payload: { context: { ...context, seq: 9 }, usage: {} },
      session_id: 'live-3',
      type: 'session.usage'
    } as unknown as GatewayEvent)
    expect(useTranscripts.getState().bySession['live-3']!.context?.seq).toBe(9)
  })

  it('routes reasoning into the trace and the status line beside it', () => {
    const event = (type: string, text: string) =>
      ({ payload: { text }, session_id: 'live-2', type }) as unknown as GatewayEvent

    routeEvent(event('message.start', ''))
    routeEvent(event('reasoning.delta', 'Apples '))
    routeEvent(event('thinking.delta', '⏳ waiting on gpt-6'))
    routeEvent(event('reasoning.delta', 'are red.'))
    expect(useTranscripts.getState().bySession['live-2']!.messages[0]).toMatchObject({
      activity: '⏳ waiting on gpt-6',
      thinking: 'Apples are red.'
    })
  })

  it('places an incident in the section transcript and notifies when the bot allows it', () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({ byName: { scout: { display_name: 'Scout', name: 'scout' } as Bot } })
    useSections.setState({
      byId: { 'section-1': { bot: 'scout', id: 'section-1' } as Section },
      liveSessionId: { 'section-1': 'live-9' }
    })
    useTranscripts.setState({ bySession: { 'live-9': emptyTranscript('live-9', 'section-1') } })
    routeEvent(incident())
    const row = useTranscripts.getState().bySession['live-9']!.messages.at(-1)!
    expect(row.error).toBe('Token expired')
    expect(row.errorDetail).toEqual({ connector: 'notion', incidentId: 'inc-1' })
    expect(notify).toHaveBeenCalledWith({
      body: 'Token expired',
      kind: 'stopped',
      sectionId: 'section-1',
      title: 'Scout stopped'
    })
    notify.mockClear()
    routeEvent(incident({ notification: 'none' }))
    expect(notify).not.toHaveBeenCalled()
    // The same incident again updates the row instead of adding a second card.
    routeEvent(incident({ incident: { connector: 'notion', id: 'inc-1', text: 'Still expired' } }))
    const rows = useTranscripts.getState().bySession['live-9']!.messages
    expect(rows.filter(item => item.error)).toHaveLength(1)
    expect(rows.at(-1)!.error).toBe('Still expired')
  })
  it('notifies when a heartbeat posts in its bot chat', () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({
      byName: { owl: { display_name: 'Owl', name: 'owl' } as Bot }
    })
    routeEvent({
      payload: {
        bot: 'owl',
        id: 'm1',
        section_id: 'chat-1',
        text: 'BA 286 on Friday now leaves at 18:40, two hours late.'
      },
      type: 'hexbot.heartbeat.message'
    } as unknown as GatewayEvent)
    expect(notify).toHaveBeenCalledWith({
      body: 'BA 286 on Friday now leaves at 18:40, two hours late.',
      kind: 'message',
      sectionId: 'chat-1',
      title: 'Owl'
    })
    // An open chat shows it at once, and only once.
    useSections.setState({
      byId: { 'chat-1': { bot: 'owl', id: 'chat-1' } as Section },
      liveSessionId: { 'chat-1': 'live-c' }
    })
    useTranscripts.setState({ bySession: { 'live-c': emptyTranscript('live-c', 'chat-1') } })

    const event = {
      payload: {
        bot: 'owl',
        row_id: 'heartbeat-m2',
        section_id: 'chat-1',
        text: 'Sam replied about the lease.',
        timestamp: 1_792_000_000
      },
      type: 'hexbot.heartbeat.message'
    } as unknown as GatewayEvent

    routeEvent(event)
    routeEvent(event)
    const shown = useTranscripts.getState().bySession['live-c']!.messages
    expect(shown.map(m => [m.id, m.role, m.text])).toEqual([
      ['heartbeat-m2', 'assistant', 'Sam replied about the lease.']
    ])
    // Notify me off: the message still lands in the chat, quietly.
    notify.mockClear()
    useBots.setState({
      byName: { owl: { display_name: 'Owl', name: 'owl', notify: false } as Bot }
    })
    routeEvent({
      payload: { bot: 'owl', section_id: 'chat-1', text: 'Later.' },
      type: 'hexbot.heartbeat.message'
    } as unknown as GatewayEvent)
    expect(notify).not.toHaveBeenCalled()
  })
  it('holds a heartbeat message until its chat has loaded', () => {
    useSections.setState({ byId: {}, liveSessionId: {} })
    routeEvent({
      payload: {
        bot: 'owl',
        row_id: 'heartbeat-m9',
        section_id: 'loading-1',
        text: 'Soon.',
        timestamp: 1
      },
      type: 'hexbot.heartbeat.message'
    } as unknown as GatewayEvent)
    expect(releaseHeartbeatMessages('loading-1')).toEqual([
      { createdAt: 1000, id: 'heartbeat-m9', text: 'Soon.' }
    ])
    expect(releaseHeartbeatMessages('loading-1')).toEqual([])
  })
  it('opens the chat from a browser notification', () => {
    const shown: { onclick: null | (() => void) }[] = []

    class FakeNotification {
      static permission = 'granted'
      onclick: null | (() => void) = null
      constructor() {
        shown.push(this)
      }
    }

    vi.stubGlobal('Notification', FakeNotification)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const opened = vi.fn()
    window.addEventListener(OPEN_SECTION_EVENT, opened)
    // The real notification path: the browser shows its own.
    resetTranscriptEffects()
    useBots.setState({ byName: { owl: { display_name: 'Owl', name: 'owl' } as Bot } })
    routeEvent({
      payload: { bot: 'owl', section_id: 'chat-1', text: 'Due tonight.' },
      type: 'hexbot.heartbeat.message'
    } as unknown as GatewayEvent)
    shown[0]!.onclick!()
    expect((opened.mock.calls[0]![0] as CustomEvent<string>).detail).toBe('chat-1')
    window.removeEventListener(OPEN_SECTION_EVENT, opened)
    hidden.mockRestore()
    vi.unstubAllGlobals()
  })
  it('still shows check-in messages from a daemon from before the heartbeat', () => {
    useSections.setState({ byId: {}, liveSessionId: {} })
    routeEvent({
      payload: { bot: 'hexbot', row_id: 'checkin-m1', section_id: 'checkins-1', text: 'Due.' },
      type: 'hexbot.checkins.message'
    } as unknown as GatewayEvent)
    expect(releaseHeartbeatMessages('checkins-1').map(row => row.id)).toEqual(['checkin-m1'])
  })
  it('stays quiet for a bot whose Notify me switch is off', () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({
      byName: { scout: { display_name: 'Scout', name: 'scout', notify: false } as Bot }
    })
    useSections.setState({
      byId: { 'section-1': { bot: 'scout', id: 'section-1' } as Section },
      liveSessionId: { 'section-1': 'live-9' }
    })
    useTranscripts.setState({ bySession: { 'live-9': emptyTranscript('live-9', 'section-1') } })
    routeEvent(incident())
    expect(notify).not.toHaveBeenCalled()
    routeEvent({
      payload: { request_id: 'a', tool: 'terminal' },
      session_id: 'live-9',
      type: 'approval.request'
    } as unknown as GatewayEvent)
    expect(notify).not.toHaveBeenCalled()
  })

  it('notifies when a room waits on you, with the words that asked, unless Notify me is off', async () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({
      byName: {
        fox: { display_name: 'Fox', name: 'fox', notify: false } as Bot,
        owl: { display_name: 'Owl', name: 'owl' } as Bot
      }
    })
    useRooms.setState({
      byId: { plans: { id: 'plans', members: [], name: 'Plans' } as never },
      eventsByRoom: {}
    })

    const event = (seq: number, kind: string, actor: string, payload: Record<string, unknown>) =>
      routeEvent({
        payload: {
          event: {
            actor_id: actor,
            actor_kind: 'bot',
            created_at: 1,
            kind,
            payload,
            room_id: 'plans',
            seq
          },
          room_id: 'plans'
        },
        type: 'hexbot.rooms.event'
      } as unknown as GatewayEvent)

    vi.useFakeTimers()
    event(1, 'message.bot', 'owl', { text: 'News', notification: 'message' })
    event(2, 'message.bot', 'owl', { text: '@fox', notification: 'none' })
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'message', body: 'News' })
    )
    notify.mockClear()
    event(3, 'message.bot', 'owl', { text: 'Found it', notification: 'done' })
    event(4, 'turn.failed', 'owl', { error: 'Offline', notification: 'stopped' })
    event(5, 'turn.failed', 'owl', { notification: 'none' })
    event(6, 'message.bot', 'owl', { text: 'When?', notification: 'ask' })
    event(7, 'message.bot', 'owl', { text: 'Where?', notification: 'ask' })
    event(8, 'waiting.human', 'owl', { trigger_seq: 6, notification: 'none' })
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    expect(notify.mock.calls.map(([n]) => [n.kind, n.body])).toEqual([
      ['done', 'Found it'],
      ['stopped', 'Offline'],
      ['ask', 'When?'],
      ['ask', 'Where?']
    ])
    notify.mockClear()
    useRooms.setState({ eventsByRoom: {} })
    event(1, 'message.bot', 'owl', { text: '@user Friday or Saturday?' })
    event(2, 'waiting.human', 'owl', { trigger_seq: 1 })
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      body: '@user Friday or Saturday?',
      kind: 'ask',
      sectionId: 'room:plans',
      title: 'Owl in Plans'
    })
    notify.mockClear()
    // Answered from another client before the wait got here: no notification.
    event(5, 'message.bot', 'owl', { text: '@user Lunch or dinner?' })
    event(6, 'message.user', 'alice', { text: 'Dinner' })
    event(7, 'waiting.human', 'owl', { trigger_seq: 5 })
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    expect(notify).not.toHaveBeenCalled()
    // A reconnect replays the wait before the answer that followed it: no notification.
    event(8, 'message.bot', 'owl', { text: '@user Tea or coffee?' })
    event(9, 'waiting.human', 'owl', { trigger_seq: 8 })
    event(10, 'message.user', 'alice', { text: 'Tea' })
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    expect(notify).not.toHaveBeenCalled()
    // A bot whose Notify me is off: no notification, though nobody answered.
    event(11, 'message.bot', 'fox', { text: '@user Which venue?' })
    event(12, 'waiting.human', 'fox', { trigger_seq: 11 })
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    expect(notify).not.toHaveBeenCalled()
    // A room deleted while the wait settled: no notification.
    event(13, 'message.bot', 'owl', { text: '@user Still there?' })
    event(14, 'waiting.human', 'owl', { trigger_seq: 13 })
    const original = useRooms.getState().refreshOne
    const refreshOne = vi.fn(async () => 'gone' as const)
    useRooms.setState({ byId: {}, refreshOne } as never)
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    vi.useRealTimers()
    await vi.waitFor(() => expect(refreshOne).toHaveBeenCalledWith('plans'))
    expect(notify).not.toHaveBeenCalled()
    useRooms.setState({ refreshOne: original })
  })

  it('reads a room the list has not loaded before it notifies about its wait', async () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({ byName: { owl: { display_name: 'Owl', name: 'owl' } as Bot } })
    const original = useRooms.getState().refreshOne

    const refreshOne = vi.fn(async () => {
      useRooms.setState({ byId: { plans: { id: 'plans', members: [], name: 'Plans' } as never } })

      return 'present' as const
    })

    useRooms.setState({ byId: {}, eventsByRoom: {}, refreshOne } as never)
    vi.useFakeTimers()
    routeEvent({
      payload: {
        event: {
          actor_id: 'owl',
          actor_kind: 'bot',
          created_at: 1,
          kind: 'waiting.human',
          payload: { trigger_seq: 1 },
          room_id: 'plans',
          seq: 2
        },
        room_id: 'plans'
      },
      type: 'hexbot.rooms.event'
    } as unknown as GatewayEvent)
    vi.advanceTimersByTime(ROOM_WAIT_SETTLE_MS)
    vi.useRealTimers()
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ sectionId: 'room:plans', title: 'Owl in Plans' })
      )
    )
    useRooms.setState({ refreshOne: original })
  })

  it('notifies about a card in a room conversation with the room, before the room turn loads', () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({ byName: { owl: { display_name: 'Owl', name: 'owl' } as Bot } })
    useSections.setState({ byId: {}, liveSessionId: {} })
    routeEvent({
      payload: {
        bot: 'owl',
        question: 'Which day?',
        request_id: 'rq',
        room_id: 'plans',
        section_id: 'stored-owl'
      },
      session_id: 'live-room-owl',
      type: 'clarify.request'
    } as unknown as GatewayEvent)
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Which day?', sectionId: 'room:plans' })
    )
    notify.mockClear()
    routeEvent({
      payload: { bot: 'owl', request_id: 'ra', room_id: 'plans', tool: 'terminal' },
      session_id: 'live-room-owl',
      type: 'approval.request'
    } as unknown as GatewayEvent)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ sectionId: 'room:plans' }))
  })

  it("honours a private thread's bot, which no section list names", () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({
      byName: { writer: { display_name: 'Writer', name: 'writer', notify: false } as Bot }
    })
    useSections.setState({ byId: {}, liveSessionId: {} })
    routeEvent({
      payload: { bot: 'writer', question: 'Which tone?', request_id: 'q' },
      session_id: 'live-thread',
      type: 'clarify.request'
    } as unknown as GatewayEvent)
    expect(notify).not.toHaveBeenCalled()
  })

  it('notifies about a question in a thread nobody has opened, with its section', () => {
    const notify = vi.fn()
    setTranscriptEffects({ notify })
    useBots.setState({ byName: { writer: { display_name: 'Writer', name: 'writer' } as Bot } })
    useSections.setState({ byId: {}, liveSessionId: {} })
    useTranscripts.setState({ bySession: {} })
    routeEvent({
      payload: { bot: 'writer', question: 'Which tone?', request_id: 'q', section_id: 'th1' },
      session_id: 'live-unopened',
      type: 'clarify.request'
    } as unknown as GatewayEvent)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ sectionId: 'th1' }))
  })
})

it('keeps warnings before a section opens and clears them when dismissed or disconnected', () => {
  routeEvent({
    type: 'warning',
    payload: { section_id: 'section-new', message: 'Connected tools need attention.' }
  } as GatewayEvent)
  expect(useTranscripts.getState().warnings['section-new']).toBe('Connected tools need attention.')
  useTranscripts.getState().setWarning('section-new', null)
  expect(useTranscripts.getState().warnings['section-new']).toBeUndefined()
  routeEvent({
    type: 'warning',
    payload: {
      section_id: 'bot-section',
      room_id: 'room-1',
      message: 'Connected tool is unavailable.'
    }
  } as GatewayEvent)
  expect(useTranscripts.getState().warnings['room:room-1:bot-section']).toBe(
    'Connected tool is unavailable.'
  )
  routeEvent({
    type: 'warning',
    payload: { section_id: 'other-bot', room_id: 'room-1', message: 'Other bot: disconnected.' }
  } as GatewayEvent)
  expect(Object.keys(useTranscripts.getState().warnings)).toHaveLength(2)
  useTranscripts.getState().dropAll()
  expect(useTranscripts.getState().warnings).toEqual({})
})

it('refreshes your identity when another client renames you', () => {
  const refresh = vi.spyOn(useMe.getState(), 'refresh').mockResolvedValue(undefined)
  routeEvent({ type: 'hexbot.users.changed', payload: {} } as never)
  expect(refresh).toHaveBeenCalledOnce()
  refresh.mockRestore()
})

it('dismisses open transcript incident cards when hexbot.bots.changed carries resolved_incidents', () => {
  const refreshBots = vi.fn()
  useTranscripts.setState({
    bySession: {
      'live-1': emptyTranscript('live-1', 'section-1'),
      'live-2': emptyTranscript('live-2', 'section-2')
    }
  })
  const store = useTranscripts.getState()
  store.incidentEvent('live-1', 'Codex error: The usage limit has been reached', {
    connector: null,
    incidentId: 'inc-quota-1'
  })
  store.incidentEvent('live-2', 'Other failure', {
    connector: null,
    incidentId: 'inc-other-2'
  })

  routeEvent(
    {
      payload: { resolved_incidents: ['inc-quota-1'], resolved_sections: ['section-1'] },
      type: 'hexbot.bots.changed'
    } as unknown as GatewayEvent,
    { refreshBots }
  )

  expect(refreshBots).toHaveBeenCalledOnce()
  expect(useTranscripts.getState().bySession['live-1']!.messages).toEqual([])
  expect(useTranscripts.getState().bySession['live-1']!.error).toBeNull()
  expect(useTranscripts.getState().bySession['live-2']!.messages).toHaveLength(1)
})
