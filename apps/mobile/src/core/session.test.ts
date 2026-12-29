import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MobileSession, type MobileConnectionState } from './session'
import { watchPush } from './push'
import type { SavedDaemon } from './types'
vi.mock('expo-constants', () => ({ default: { deviceName: 'Studio phone' } }))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('./push', () => ({ watchPush: vi.fn(() => vi.fn()) }))
vi.mock('expo-crypto', () => ({
  randomUUID: () => 'fresh-request',
  getRandomBytes: (n: number) => new Uint8Array(n).fill(9)
}))
vi.mock('./storage', () => ({ proofKey: async () => '01'.repeat(32) }))
/** A socket the test drives as the daemon would. */
class FakeWebSocket extends EventTarget {
  static OPEN = 1
  static instances: FakeWebSocket[] = []
  binaryType = 'blob'
  readyState = 0
  sent: string[] = []
  constructor(readonly url: string) {
    super()
    FakeWebSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close'))
  }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  drop() {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close', { code: 1006 }))
  }
  ready(payload: Record<string, unknown> = {}) {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          jsonrpc: '2.0',
          method: 'event',
          params: {
            type: 'gateway.ready',
            payload: { heartbeat: true, replay_epoch: 'e1', resume: true, seq: 7, ...payload }
          }
        })
      })
    )
  }
  param(name: string) {
    return new URL(this.url).searchParams.get(name)
  }
}
const daemon: SavedDaemon = {
  id: 'd',
  name: 'Owl',
  origin: 'https://daemon.example',
  kind: 'local',
  deviceId: 'device'
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
let sockets: FakeWebSocket[]
let tickets: number
let refuse: boolean
function start() {
  const states: MobileConnectionState[] = []
  const links: string[] = []
  const ready = vi.fn(async () => {})
  const session = new MobileSession(
    daemon,
    'hxb_device',
    state => states.push(state),
    ready,
    () => {},
    link => links.push(link)
  )
  return { links, ready, session, states }
}
async function connect(session: MobileSession) {
  const connecting = session.connect()
  await vi.waitFor(() => expect(sockets).toHaveLength(1))
  sockets[0]!.open()
  sockets[0]!.ready()
  await connecting
}
describe('a phone that changes network', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    FakeWebSocket.instances = []
    sockets = FakeWebSocket.instances
    tickets = 0
    refuse = false
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => (refuse ? json({ error: 'revoked' }, 401) : json({ ticket: `t${++tickets}` })))
    )
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it('keeps its connection while the socket under it is replaced', async () => {
    const { links, ready, session, states } = start()
    await connect(session)
    expect(states).toEqual(['connecting', 'connected'])
    // A daemon on another computer is asked to compress large answers.
    expect(sockets[0]!.param('v')).toBe('2')
    expect(sockets[0]!.param('gz')).toBe('1')
    const call = session.client.request<{ ok: boolean }>('hexbot.bots.list')
    sockets[0]!.drop()
    expect(links).toEqual(['down'])
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    // Another ticket, and the place to continue from.
    expect(sockets[1]!.param('ticket')).toBe('t2')
    expect(sockets[1]!.param('resume')).toBe('e1.7')
    sockets[1]!.open()
    sockets[1]!.ready({ resumed: { complete: true, events: 0 } })
    await vi.waitFor(() => expect(links).toEqual(['down', 'up']))
    // The call that was waiting went out again and is answered once.
    const again = JSON.parse(sockets[1]!.sent.find(data => data.includes('hexbot.bots.list'))!)
    sockets[1]!.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ jsonrpc: '2.0', id: again.id, result: { ok: true } })
      })
    )
    await expect(call).resolves.toEqual({ ok: true })
    // Never offline, and nothing read again.
    expect(states).toEqual(['connecting', 'connected'])
    expect(ready).toHaveBeenCalledOnce()
    session.stop()
  })
  it('goes offline and reconnects from scratch when the daemon restarted', async () => {
    const { ready, session, states } = start()
    await connect(session)
    sockets[0]!.drop()
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    sockets[1]!.open()
    sockets[1]!.ready({ replay_epoch: 'e2', resumed: { complete: false, events: 0 } })
    await vi.waitFor(() => expect(states.at(-1)).toBe('offline'))
    await vi.waitFor(() => expect(sockets).toHaveLength(3), { timeout: 3000 })
    sockets[2]!.open()
    sockets[2]!.ready({ replay_epoch: 'e2' })
    await vi.waitFor(() => expect(states.at(-1)).toBe('connected'))
    expect(sockets[2]!.param('resume')).toBeNull()
    expect(ready).toHaveBeenCalledTimes(2)
    session.stop()
  })
  it('finds a revoked device at once instead of waiting out the link', async () => {
    const { session, states } = start()
    await connect(session)
    refuse = true
    sockets[0]!.drop()
    await vi.waitFor(() => expect(states.at(-1)).toBe('revoked'), { timeout: 3000 })
    expect(sockets).toHaveLength(1)
  })
  it('stops replacing the socket once the app goes to the background', async () => {
    const { links, session } = start()
    await connect(session)
    session.suspend()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sockets).toHaveLength(1)
    expect(links).toEqual([])
    session.stop()
  })
  it('checks the socket when the phone changes network, but never from the background', async () => {
    const { session } = start()
    await connect(session)
    const pings = () => sockets[0]!.sent.filter(data => data.includes('gateway.ping')).length
    const before = pings()
    session.networkChanged()
    expect(pings()).toBe(before + 1)
    session.suspend()
    session.networkChanged()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sockets).toHaveLength(1)
    session.stop()
  })
  it('starts push registration before chat sync, even if loading the chat fails', async () => {
    const { ready, session } = start()
    ready.mockRejectedValueOnce(new Error('history failed'))
    await connect(session)
    expect(watchPush).toHaveBeenCalledWith(expect.any(Function), daemon.deviceId)
    expect(watchPush).toHaveBeenCalledBefore(ready)
    expect(vi.mocked(watchPush).mock.results[0]!.value).toHaveBeenCalled()
    session.stop()
  })
  it('resumes a backgrounded send without fetching all the lists or losing the acknowledgment', async () => {
    const { links, session, ready } = start()
    await connect(session)
    const first = sockets[0]!
    const call = session.client.request('prompt.submit', { text: 'Hello' })
    session.suspend()
    expect(first.readyState).toBe(3)
    expect(vi.mocked(watchPush).mock.results[0]!.value).toHaveBeenCalled()
    await session.connect()
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    const second = sockets[1]!
    expect(second.param('resume')).toBe('e1.7')
    second.open()
    second.ready({ resumed: { complete: true, events: 0 } })
    await vi.waitFor(() => expect(links).toEqual(['down', 'up']))
    expect(watchPush).toHaveBeenCalledTimes(2)
    expect(ready).toHaveBeenCalledOnce()
    const calls = (socket: FakeWebSocket) => socket.sent.filter(data => !data.includes('gateway.ping'))
    expect(calls(second)).toEqual(calls(first))
    second.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ id: JSON.parse(calls(first)[0]!).id, result: 'sent' })
    }))
    await expect(call).resolves.toBe('sent')
    await session.connect()
    expect(ready).toHaveBeenCalledOnce()
    session.stop()
  })
})
