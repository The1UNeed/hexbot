import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'

import type * as api from '../lib/api'
import {
  HISTORY_PAGE,
  sectionsEarlier,
  sectionsHistory,
  sectionsOpen,
  sessionHistory
} from '../lib/api'
import { authorizeCache, cachedHistory, resetDeviceCacheForTests } from '../lib/device-cache'
import type { DaemonInfo, Section } from '../lib/types'

import { useConnection } from './connection'
import { keepHistory, useSections } from './sections'
import { resetTranscriptEffects, setTranscriptEffects, useTranscripts } from './transcripts'

vi.mock('../lib/api', async original => ({
  ...(await original<typeof api>()),
  sectionsEarlier: vi.fn(),
  sectionsHistory: vi.fn(),
  sectionsOpen: vi.fn(),
  sessionHistory: vi.fn()
}))

const scope = 'remote:switch.test:9119'
const section = { id: 's', bot: 'writer', live_session_id: 'live' } as Section
const said = (text: string) => ({ role: 'assistant', row_id: text, text })
const texts = (messages?: { text: string }[]) => messages?.map(message => message.text)
const shown = () => useTranscripts.getState().bySession.live

const daemon = (info: Partial<DaemonInfo> = {}) =>
  ({
    install_id: 'daemon',
    one_chat: true,
    section_history: true,
    transcript_identity: true,
    ...info
  }) as DaemonInfo

beforeEach(async () => {
  await resetDeviceCacheForTests()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
  useConnection.setState({
    target: { kind: 'remote', host: 'switch.test', port: 9119, tls: false, deviceToken: 'test' },
    epoch: 'epoch',
    daemon: daemon()
  })
  useSections.getState().reset()
  useTranscripts.getState().dropAll()
  await authorizeCache(scope, 'daemon', () => true)
  setTranscriptEffects({ ackApproval: vi.fn(), notify: vi.fn(), touchSection: vi.fn() })
  vi.resetAllMocks()
})

afterEach(async () => {
  resetTranscriptEffects()
  await resetDeviceCacheForTests()
  vi.unstubAllGlobals()
})

describe('switching to a bot', () => {
  it('opens an empty chat in one request and keeps anything written since the list', async () => {
    useSections.setState({ byId: { s: { ...section, message_count: 0 } } })
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      messages: [said('One')]
    })
    await useSections.getState().open('s')
    expect(sectionsHistory).not.toHaveBeenCalled()
    expect(texts(shown()?.messages)).toEqual(['One'])
    expect(sectionsOpen).toHaveBeenCalledOnce()
  })

  it('shows a chat read ahead without starting its bot, and reads only what is new', async () => {
    vi.mocked(sectionsHistory).mockResolvedValueOnce({
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('One'), said('Two')]
    })
    await useSections.getState().prefetch('s')

    // Read ahead in the background: it never holds back a reply on a slow link.
    expect(sectionsHistory).toHaveBeenCalledWith('s', undefined, true, undefined)
    expect(sectionsOpen).not.toHaveBeenCalled()
    expect(texts(useSections.getState().cachedMessages.s)).toEqual(['One', 'Two'])

    vi.mocked(sectionsHistory).mockResolvedValueOnce({
      history_cursor: 'c2',
      history_delta: true,
      messages: [said('Three')]
    })
    await useSections.getState().prefetch('s')

    expect(sectionsHistory).toHaveBeenLastCalledWith('s', 'c1', true, undefined)
    expect(texts(useSections.getState().cachedMessages.s)).toEqual(['One', 'Two', 'Three'])
    // The disk keeps the cursor with the rows, for the next start.
    await vi.waitFor(async () =>
      expect(await cachedHistory(scope, 's')).toMatchObject({ complete: true, cursor: 'c2' })
    )
  })

  it('opens with the cursor of what it read ahead and adds only the new rows', async () => {
    vi.mocked(sectionsHistory).mockResolvedValueOnce({
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('One')]
    })
    await useSections.getState().prefetch('s')
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      busy: false,
      history_cursor: 'c2',
      history_delta: true,
      messages: [said('Two')]
    })

    await useSections.getState().open('s')

    expect(sectionsOpen).toHaveBeenCalledWith('s', 'c1', undefined)
    expect(texts(shown()?.messages)).toEqual(['One', 'Two'])
    expect(useSections.getState().cachedMessages.s).toBeUndefined()
  })

  it('keeps the messages shown when an open finds nothing new, and still ends a finished turn', async () => {
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      busy: true,
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('One')]
    })
    await useSections.getState().open('s')
    const messages = shown()!.messages
    expect(shown()?.turnActive).toBe(true)
    expect(shown()?.streamingMessageId).toBeNull()
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      busy: false,
      history_cursor: 'c1',
      history_delta: true,
      messages: []
    })

    await useSections.getState().open('s')

    expect(sectionsOpen).toHaveBeenLastCalledWith('s', 'c1', undefined)
    // Ending the turn settles its last message; every message stays the one drawn.
    expect(shown()!.messages[0]).toBe(messages[0])
    expect(shown()!.turnActive).toBe(false)
  })

  it('builds the transcript again when something happened to it since the last read', async () => {
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('One')]
    })
    await useSections.getState().open('s')
    useTranscripts.getState().appendUserMessage('live', 'Hello')
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c1',
      history_delta: true,
      messages: []
    })

    await useSections.getState().open('s')

    expect(texts(shown()?.messages)).toEqual(['One', 'Hello'])
  })

  it('leaves a chat with a loaded transcript to its events', async () => {
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('One')]
    })
    await useSections.getState().open('s')
    vi.mocked(sectionsHistory).mockClear()

    await useSections.getState().prefetch('s')

    expect(sectionsHistory).not.toHaveBeenCalled()
  })

  it('never asks a daemon from before section_history, which opens chats as before', async () => {
    useConnection.setState({ daemon: daemon({ section_history: undefined }) })

    await useSections.getState().prefetch('s')

    expect(sectionsHistory).not.toHaveBeenCalled()
  })

  it('keeps only the newest part of a long chat drawn ahead, however much it holds', async () => {
    const rows = Array.from({ length: 900 }, (_, index) => said(`m${index}`))
    vi.mocked(sectionsHistory).mockResolvedValueOnce({
      history_cursor: 'c1',
      history_delta: false,
      messages: rows
    })

    await useSections.getState().prefetch('s')

    const preview = useSections.getState().cachedMessages.s!
    expect(preview.length).toBeLessThanOrEqual(500)
    expect(preview.at(-1)?.text).toBe('m899')
    // The whole history is still held, so the open asks only for what is new.
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c1',
      history_delta: true,
      messages: []
    })
    await useSections.getState().open('s')
    expect(sectionsOpen).toHaveBeenCalledWith('s', 'c1', undefined)
    expect(shown()?.messages).toHaveLength(900)
  })

  it('keeps a finished turn with what it holds, so the chat shows it next time', async () => {
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section: { ...section, bot: 'writer' },
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('One')]
    })
    await useSections.getState().open('s')
    useSections.setState({ byId: { s: section } })
    vi.mocked(sessionHistory).mockResolvedValueOnce({
      history_cursor: 'c2',
      history_delta: true,
      messages: [said('Two')]
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    keepHistory('s', 'live')
    await vi.advanceTimersByTimeAsync(2000)
    vi.useRealTimers()

    // Only the turn's rows come over, and the next open asks only for what follows them.
    await vi.waitFor(() => expect(sessionHistory).toHaveBeenCalledWith('live', 'c1', undefined))
    await vi.waitFor(async () =>
      expect(await cachedHistory(scope, 's')).toMatchObject({ complete: true, cursor: 'c2' })
    )
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c2',
      history_delta: true,
      messages: []
    })
    await useSections.getState().open('s')
    expect(sectionsOpen).toHaveBeenLastCalledWith('s', 'c2', undefined)
    expect(texts(shown()?.messages)).toEqual(['One', 'Two'])
  })

  it('reads the whole history again when it holds only the newest part', async () => {
    vi.mocked(sectionsOpen).mockResolvedValueOnce({ section, messages: [said('One')] })

    await useSections.getState().open('s')

    // No cursor from an older daemon: the next open reads everything.
    vi.mocked(sectionsOpen).mockResolvedValueOnce({ section, messages: [said('One')] })
    await useSections.getState().open('s')
    expect(sectionsOpen).toHaveBeenLastCalledWith('s', undefined, undefined)
  })
})

describe('a long chat', () => {
  beforeEach(() => useConnection.setState({ daemon: daemon({ history_pages: true }) }))

  const firstPage = async () => {
    vi.mocked(sectionsHistory).mockResolvedValueOnce({
      history_before: 'b1',
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('Three'), said('Four')]
    })
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c1',
      history_delta: true,
      messages: []
    })
    await useSections.getState().open('s')
  }

  it('opens on its newest messages and keeps where the rest begin, on disk too', async () => {
    await firstPage()

    expect(sectionsHistory).toHaveBeenCalledWith('s', undefined, false, HISTORY_PAGE)
    // The newest rows take the rows after them, like a whole history.
    expect(sectionsOpen).toHaveBeenCalledWith('s', 'c1', HISTORY_PAGE)
    expect(texts(shown()?.messages)).toEqual(['Three', 'Four'])
    expect(useSections.getState().earlierById).toEqual({ s: true })
    await vi.waitFor(async () =>
      expect(await cachedHistory(scope, 's')).toMatchObject({ before: 'b1', cursor: 'c1' })
    )

    // The next start sends the cursor of the rows on disk, not a fresh read.
    useSections.getState().reset()
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c2',
      history_delta: true,
      messages: [said('Five')]
    })
    await useSections.getState().open('s')
    expect(sectionsHistory).toHaveBeenCalledTimes(1)
    expect(sectionsOpen).toHaveBeenLastCalledWith('s', 'c1', HISTORY_PAGE)
    expect(texts(shown()?.messages)).toEqual(['Three', 'Four', 'Five'])
    expect(useSections.getState().earlierById).toEqual({ s: true })
  })

  it('puts the earlier messages in front, until it reaches the start', async () => {
    await firstPage()
    vi.mocked(sectionsEarlier).mockResolvedValueOnce({
      history_before: 'b0',
      messages: [said('Two')]
    })

    expect(await useSections.getState().loadEarlier('s')).toBe(true)
    expect(sectionsEarlier).toHaveBeenCalledWith('s', 'b1', HISTORY_PAGE)
    expect(texts(shown()?.messages)).toEqual(['Two', 'Three', 'Four'])

    vi.mocked(sectionsEarlier).mockResolvedValueOnce({
      history_before: null,
      messages: [said('One')]
    })
    expect(await useSections.getState().loadEarlier('s')).toBe(true)
    expect(sectionsEarlier).toHaveBeenLastCalledWith('s', 'b0', HISTORY_PAGE)
    expect(texts(shown()?.messages)).toEqual(['One', 'Two', 'Three', 'Four'])
    expect(useSections.getState().earlierById).toEqual({})
    expect(await useSections.getState().loadEarlier('s')).toBe(false)
    expect(sectionsEarlier).toHaveBeenCalledTimes(2)

    // Rows that came later still append after all of them.
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_cursor: 'c2',
      history_delta: true,
      messages: [said('Five')]
    })
    await useSections.getState().open('s')
    expect(sectionsOpen).toHaveBeenLastCalledWith('s', 'c1', HISTORY_PAGE)
    expect(texts(shown()?.messages)).toEqual(['One', 'Two', 'Three', 'Four', 'Five'])
  })

  it('shows the earlier messages of a chat read ahead before it is live', async () => {
    vi.mocked(sectionsHistory).mockResolvedValueOnce({
      history_before: 'b1',
      history_cursor: 'c1',
      history_delta: false,
      messages: [said('Three'), said('Four')]
    })
    await useSections.getState().prefetch('s')
    expect(sectionsHistory).toHaveBeenCalledWith('s', undefined, true, HISTORY_PAGE)
    expect(useSections.getState().earlierById).toEqual({ s: true })
    vi.mocked(sectionsEarlier).mockResolvedValueOnce({
      history_before: null,
      messages: [said('Two')]
    })

    expect(await useSections.getState().loadEarlier('s')).toBe(true)
    expect(texts(useSections.getState().cachedMessages.s)).toEqual(['Two', 'Three', 'Four'])
    expect(useSections.getState().earlierById).toEqual({})
  })

  it('reads its newest messages again when the chat changed since', async () => {
    await firstPage()
    vi.mocked(sectionsEarlier).mockRejectedValueOnce(
      Object.assign(new Error('changed'), { code: 4247 })
    )
    vi.mocked(sectionsOpen).mockResolvedValueOnce({
      section,
      history_before: 'b9',
      history_cursor: 'c9',
      history_delta: false,
      messages: [said('Rewritten')]
    })

    expect(await useSections.getState().loadEarlier('s')).toBe(false)
    expect(sectionsOpen).toHaveBeenLastCalledWith('s', undefined, HISTORY_PAGE)
    expect(texts(shown()?.messages)).toEqual(['Rewritten'])
    expect(useSections.getState().earlierById).toEqual({ s: true })
  })

  // Messages this window sent overnight, before the bot worked for more rows than one read brings.
  describe('sent messages older than the rows a read brings', () => {
    const start = Date.UTC(2026, 11, 25, 0, 28)
    const at = (minute: number) => start / 1000 + minute * 60

    const reply = (text: string, minute: number) => ({ ...said(text), timestamp: at(minute) })

    const asked = (text: string, minute: number, input_id?: string) => ({
      role: 'user',
      row_id: text,
      text,
      timestamp: at(minute),
      input_id
    })

    const send = (
      text: string,
      minute: number,
      status: 'accepted' | 'rejected' | 'unknown' = 'accepted'
    ) => {
      vi.setSystemTime(start + minute * 60_000)
      const store = useTranscripts.getState()
      const sent = store.appendUserMessage('live', text)
      store.inputSubmitting('live', sent.id, [])
      store.inputSettled('live', sent.id, sent.inputId, status, [])

      return sent.inputId!
    }

    const reopen = async (messages: api.HistoryRow[], more = {}) => {
      vi.setSystemTime(start + 11 * 3_600_000)
      vi.mocked(sectionsOpen).mockResolvedValueOnce({
        section,
        busy: false,
        history_before: 'b2',
        history_cursor: 'c2',
        history_delta: false,
        messages,
        ...more
      })
      await useSections.getState().open('s')
    }

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: start - 60_000 })
      await firstPage()
    })

    afterEach(() => void vi.useRealTimers())

    it('never moves them below newer replies, and shows each once when scrolled back to', async () => {
      const vault = send('Check my vault', 0)
      const ssh = send('Go and ssh', 2)

      // The next message came from another client, so nothing here is in the page.
      await reopen([asked('Add a node', 21), reply('All nodes are monitored', 676)])
      expect(texts(shown()?.messages)).toEqual(['Add a node', 'All nodes are monitored'])

      vi.mocked(sectionsEarlier).mockResolvedValueOnce({
        history_before: 'b1',
        messages: [
          asked('Check my vault', 0, vault),
          reply('Checked', 1),
          asked('Go and ssh', 2, ssh),
          reply('Connected', 3)
        ]
      })
      expect(await useSections.getState().loadEarlier('s')).toBe(true)
      expect(texts(shown()?.messages)).toEqual([
        'Check my vault',
        'Checked',
        'Go and ssh',
        'Connected',
        'Add a node',
        'All nodes are monitored'
      ])
    })

    it('keeps a message still waiting for the bot at the end', async () => {
      // The bot took the first one late, so its row is newer than the second one's send.
      const first = send('Add a node', 0)
      send('Still waiting', 2)
      await reopen([asked('Add a node', 21, first), reply('Working', 29)], { busy: true })
      expect(texts(shown()?.messages)).toEqual(['Add a node', 'Working', 'Still waiting'])
    })

    it('keeps an older message in sight, above newer replies, until it is known to be saved', async () => {
      send('Refused', 0, 'rejected')
      send('Taken', 2)
      await reopen([asked('Add a node', 21), reply('Working', 29)], { busy: true })
      expect(texts(shown()?.messages)).toEqual(['Refused', 'Taken', 'Add a node', 'Working'])
    })

    it('shows an unconfirmed message once after its saved row is scrolled back to', async () => {
      const vault = send('Check my vault', 0, 'unknown')
      const { row } = shown()!.messages.at(-1)!.submission!
      await reopen([asked('Add a node', 21), reply('All nodes are monitored', 676)])
      expect(texts(shown()?.messages)).toContain('Check my vault')

      vi.mocked(sectionsEarlier).mockResolvedValueOnce({
        history_before: 'b1',
        messages: [asked('Check my vault', 0, vault), reply('Checked', 1)]
      })
      expect(await useSections.getState().loadEarlier('s')).toBe(true)
      expect(texts(shown()?.messages)).toEqual([
        'Check my vault',
        'Checked',
        'Add a node',
        'All nodes are monitored'
      ])
      // Its Retry still finds it.
      expect(shown()?.messages[0]).toMatchObject({ createdAt: 0, submission: { row } })
    })
  })
})
