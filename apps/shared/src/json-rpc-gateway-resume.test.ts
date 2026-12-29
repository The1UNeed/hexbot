import { gunzipSync, gzipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { JsonRpcGatewayClient, type LinkState } from './json-rpc-gateway'

/** A WebSocket stand-in the test drives as the daemon would. */
class FakeWebSocket extends EventTarget {
  static OPEN = 1
  static instances: FakeWebSocket[] = []

  binaryType = 'blob'
  bufferedAmount = 0
  readyState = 0
  sent: string[] = []
  url: string

  constructor(url: string) {
    super()
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.readyState === 3) {
      return
    }

    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close'))
  }

  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }

  /** The other end went away, with a close code. */
  drop(code = 1006): void {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close', { code }))
  }

  frame(value: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
  }

  bytes(data: Uint8Array): void {
    this.dispatchEvent(new MessageEvent('message', { data: data.buffer }))
  }

  ready(payload: Record<string, unknown> = {}): void {
    this.frame({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        type: 'gateway.ready',
        payload: { heartbeat: true, replay_epoch: 'epoch-1', resume: true, ...payload }
      }
    })
  }

  event(type: string, seq: number, payload: unknown = {}, session = 's1'): void {
    this.frame({ jsonrpc: '2.0', method: 'event', params: { type, session_id: session, seq, payload } })
  }

  requests(): { background?: boolean; id: string; key?: string; method: string; params: Record<string, unknown> }[] {
    return this.sent.map(data => JSON.parse(data)).filter(request => request.method !== 'gateway.ping')
  }

  param(name: string): null | string {
    return new URL(this.url).searchParams.get(name)
  }
}

let sockets: FakeWebSocket[]
let addresses: string[]

/** One piece of a large frame, as `server_link.rs` writes it. */
function piece(id: number, payload: Uint8Array, flags: number): Uint8Array {
  const message = new Uint8Array(6 + payload.length)

  message[0] = 1
  message[1] = flags
  new DataView(message.buffer).setUint32(2, id)
  message.set(payload, 6)

  return message
}

function pieces(id: number, body: Uint8Array, flags: number, size = 1000): Uint8Array[] {
  const out: Uint8Array[] = []

  for (let offset = 0; offset < body.length; offset += size) {
    const last = offset + size >= body.length

    out.push(piece(id, body.subarray(offset, offset + size), flags | (last ? 1 : 0)))
  }

  return out
}

function makeClient(options: ConstructorParameters<typeof JsonRpcGatewayClient>[0] = {}) {
  return new JsonRpcGatewayClient({
    connectTimeoutMs: 1000,
    heartbeatDeadlineMs: 0,
    heartbeatIntervalMs: 0,
    inflate: gunzipSync,
    reopen: () => {
      const address = `ws://daemon.test/api/ws?ticket=t${addresses.length + 1}`

      addresses.push(address)

      return Promise.resolve(address)
    },
    socketFactory: url => new FakeWebSocket(url) as unknown as WebSocket,
    ...options
  })
}

async function connected(client: JsonRpcGatewayClient, ready: Record<string, unknown> = {}) {
  const opening = client.connect('ws://daemon.test/api/ws?ticket=t0')
  const socket = sockets.at(-1)!

  socket.open()
  await opening
  socket.ready(ready)

  return socket
}

/** Lets the client's own promises settle; no timer moves. */
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

/** The socket of a resume in progress, opened and confirmed by the daemon. */
async function resumeOn(resumed: Record<string, unknown> = { complete: true, events: 0 }) {
  await settle()

  const socket = sockets.at(-1)!

  socket.open()
  socket.ready({ resumed })
  await settle()

  return socket
}

describe('a connection that outlives its socket', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    sockets = FakeWebSocket.instances
    addresses = []
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('moves HTTP links only when a replacement socket confirms the resume', async () => {
    const client = makeClient({ reopen: async () => 'wss://relay.test:8443/api/ws?ticket=secret' })
    const first = await connected(client)
    expect(client.httpOrigin).toBe('http://daemon.test')
    first.drop()
    await settle()
    const replacement = sockets.at(-1)!
    replacement.open()
    expect(client.httpOrigin).toBe('http://daemon.test')
    replacement.ready({ resumed: { complete: true, events: 0 } })
    await settle()
    expect(client.httpOrigin).toBe('https://relay.test:8443')
    client.close()
    expect(client.httpOrigin).toBeUndefined()
  })

  it('says what it understands in the address', async () => {
    const client = makeClient()
    const socket = await connected(client)

    expect(socket.param('ticket')).toBe('t0')
    expect(socket.param('v')).toBe('2')
    expect(socket.param('delta')).toBe('1')
    expect(socket.param('gz')).toBe('1')
    expect(socket.param('resume')).toBeNull()
    expect(socket.binaryType).toBe('arraybuffer')
    client.close()
  })

  it('restores compact text with its full message identity and resumes at the latest delta', async () => {
    const client = makeClient()
    const seen: unknown[] = []
    client.on('message.delta', event => seen.push(event))
    const first = await connected(client)
    const fields = { message_id: 'm1', turn_id: 't1' }
    first.event('message.delta', 11, { ...fields, text: 'first' }, 'chat')
    first.frame({ jsonrpc: '2.0', id: 'heartbeat-1', result: { pong: true } })
    first.frame({ jsonrpc: '2.0', method: 'delta', params: { seq: 15, text: ' 你好' } })
    expect(seen).toEqual([
      { type: 'message.delta', session_id: 'chat', seq: 11, payload: { ...fields, text: 'first' } },
      { type: 'message.delta', session_id: 'chat', seq: 15, payload: { ...fields, text: ' 你好' } }
    ])
    first.drop()
    const next = await resumeOn()
    expect(next.param('resume')).toBe('epoch-1.15')
    next.frame({ jsonrpc: '2.0', method: 'delta', params: { seq: 16, text: 'no base here' } })
    expect(client.linkState).toBe('down')
    expect(seen).toHaveLength(2)
    client.close()
  })

  it('never asks a daemon on this computer, or without an inflater, to compress', async () => {
    const local = makeClient()
    const opening = local.connect('ws://127.0.0.1:9119/api/ws?ticket=t0')

    sockets.at(-1)!.open()
    await opening
    expect(sockets.at(-1)!.param('gz')).toBeNull()
    local.close()

    const plain = makeClient({ inflate: undefined })

    expect((await connected(plain)).param('gz')).toBeNull()
    plain.close()
  })

  it('replaces a dropped socket without closing, and continues from the last event', async () => {
    const client = makeClient()
    const states: string[] = []
    const links: LinkState[] = []
    const seen: string[] = []

    client.onState(state => states.push(state))
    client.onLink(link => links.push(link))
    client.onEvent(event => seen.push(event.type))

    const first = await connected(client, { seq: 40 })

    first.event('message.start', 41)
    first.event('message.delta', 42)
    first.drop()

    expect(client.connectionState).toBe('open')
    expect(client.linkState).toBe('down')

    const second = await resumeOn({ complete: true, events: 2 })

    // The daemon is told the process and the position, and sends the rest.
    expect(second.param('resume')).toBe('epoch-1.42')
    expect(second.param('ticket')).toBe('t1')
    second.event('message.delta', 43)
    second.event('message.complete', 44)

    expect(client.linkState).toBe('up')
    expect(links).toEqual(['down', 'up'])
    // The app never hears of a second connection.
    expect(states).toEqual(['idle', 'connecting', 'open'])
    expect(seen).toEqual([
      'gateway.ready',
      'message.start',
      'message.delta',
      'message.delta',
      'message.complete'
    ])
    expect(client.socketId).toBe(2)
    client.close()
  })

  it('continues from where the connection started when no event arrived yet', async () => {
    const client = makeClient()
    const first = await connected(client, { seq: 900 })

    first.drop()

    expect((await resumeOn()).param('resume')).toBe('epoch-1.900')
    client.close()
  })

  it('resumes after the events held back during a reconnect, so none shows twice', async () => {
    const client = makeClient()
    const text: string[] = []

    client.on('message.delta', event => text.push(String((event.payload as { text?: string }).text)))

    const first = await connected(client, { seq: 0 })

    first.event('message.delta', 1, { text: 'a' })
    // The daemon cannot continue this connection, so the owner reconnects
    // from scratch and asks for the missed events up to where the new
    // socket's live events start.
    first.drop()
    await settle()
    sockets.at(-1)!.open()
    sockets.at(-1)!.ready({ resumed: { complete: false, events: 0 } })
    await settle()
    expect(client.connectionState).toBe('closed')
    const opening = client.connect('ws://daemon.test/api/ws?ticket=t9')
    const second = sockets.at(-1)!

    second.open()
    await opening
    second.ready({ seq: 2 })
    await settle()
    expect(second.requests().find(request => request.method === 'session.events.since')?.params).toEqual({
      last_seen: 1,
      session_id: 's1',
      until: 2
    })
    // Live text waits behind that answer, and then this socket goes too.
    second.event('message.delta', 3, { text: 'c' })
    second.drop()

    const third = await resumeOn()

    // The daemon is not asked again for what the client already holds.
    expect(third.param('resume')).toBe('epoch-1.3')
    third.event('message.delta', 4, { text: 'd' })
    const replay = third.requests().find(request => request.method === 'session.events.since')

    third.frame({
      jsonrpc: '2.0',
      id: replay?.id,
      result: { events: [{ type: 'message.delta', session_id: 's1', seq: 2, payload: { text: 'b' } }] }
    })
    await vi.waitFor(() => expect(text.join('')).toBe('abcd'))
    client.close()
  })

  it('sends calls still waiting again under the same key, and answers them once', async () => {
    const client = makeClient()
    const first = await connected(client)
    const rename = client.request<{ ok: boolean }>('hexbot.bots.update', { name: 'owl' })
    const [asked] = first.requests()

    expect(asked?.key).toMatch(/^[0-9a-f]{18}:r1$/)
    first.drop()

    // A call made while the link is down waits for the next socket.
    const list = client.request<{ bots: string[] }>('hexbot.bots.list')
    const second = await resumeOn()

    expect(second.requests().map(request => [request.method, request.id, request.key])).toEqual([
      ['hexbot.bots.update', asked?.id, asked?.key],
      ['hexbot.bots.list', 'r2', asked?.key?.replace(':r1', ':r2')]
    ])
    second.frame({ jsonrpc: '2.0', id: 'r1', result: { ok: true } })
    second.frame({ jsonrpc: '2.0', id: 'r2', result: { bots: ['owl'] } })

    await expect(rename).resolves.toEqual({ ok: true })
    await expect(list).resolves.toEqual({ bots: ['owl'] })
    client.close()
  })

  it.each(['closing', 'throws'])('recovers a socket that %s while sending a message', async failure => {
    const client = makeClient()
    const first = await connected(client)

    if (failure === 'closing') {first.readyState = 2}
    else {first.send = frame => {
      first.sent.push(frame)
      throw new Error('lost network')
    }}

    const pending = client.request('prompt.submit', { text: 'Hello' })
    expect(client.linkState).toBe('down')
    const second = await resumeOn()
    const [request] = second.requests()
    expect(request?.params).toEqual({ text: 'Hello' })

    if (failure === 'throws') {expect(second.requests()).toEqual(first.requests())}
    second.frame({ id: request!.id, result: 'accepted' })
    await expect(pending).resolves.toBe('accepted')
    client.close()
  })

  it('parks an in-flight resume without redialling until the phone wakes', async () => {
    vi.useFakeTimers()
    const client = makeClient()
    const first = await connected(client)
    const outcome = client.request('prompt.submit', { text: 'still here' })
    first.drop()
    await settle()
    const connecting = sockets[1]!
    client.suspend()
    expect(connecting.readyState).toBe(3)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(2)
    client.probe()
    const next = await resumeOn()
    expect(next.requests()).toEqual(first.requests())
    next.frame({ id: next.requests()[0]!.id, result: true })
    await expect(outcome).resolves.toBe(true)
    client.close()
  })

  it('never replays a request after the phone slept past the resume deadline', async () => {
    vi.useFakeTimers()
    const client = makeClient()
    await connected(client)
    const outcome = client.request('prompt.submit').catch((error: Error) => error.message)
    client.suspend()
    vi.setSystemTime(Date.now() + 300_000)
    client.probe()
    expect(client.connectionState).toBe('closed')
    await expect(outcome).resolves.toBe('WebSocket closed')
    expect(addresses).toEqual([])
  })

  it('retries unreadable compressed responses without gzip, from the last good event', async () => {
    const client = makeClient({ inflate: () => { throw new Error('bad gzip') } })
    const first = await connected(client, { seq: 9 })
    const call = client.request('hexbot.sections.history')
    first.bytes(piece(1, new Uint8Array([9]), 3))
    first.event('message.complete', 11)
    const second = await resumeOn()
    expect(second.param('gz')).toBeNull()
    expect(second.param('resume')).toBe('epoch-1.9')
    expect(second.requests()).toEqual(first.requests())
    second.frame({ id: second.requests()[0]!.id, result: 'history' })
    await expect(call).resolves.toBe('history')
    client.close()
  })

  it('skips pings during active transfers and while one remains unanswered', async () => {
    vi.useFakeTimers()
    const client = makeClient({ heartbeatDeadlineMs: 10_000, heartbeatIntervalMs: 4000 })
    const socket = await connected(client)

    for (let i = 1; i <= 20; i++) {
      await vi.advanceTimersByTimeAsync(1000)
      socket.event('message.delta', i)
    }

    // Only the one that timed the round trip as the socket opened.
    expect(socket.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(8000)
    expect(socket.sent).toHaveLength(2)
    client.close()
  })

  it("stops a call's time while the link is down, and gives it all again once it goes out", async () => {
    vi.useFakeTimers()

    const client = makeClient({ requestTimeoutMs: 30_000 })
    const first = await connected(client)

    const outcome = client.request('prompt.submit', { text: 'hi' }).then(
      () => 'answered',
      (error: Error) => error.message
    )

    // A timeout the caller chose runs on through a drop, even one as long as the default.
    const own = client.request('hexbot.bots.list', {}, 30_000).catch((error: Error) => error.message)

    await vi.advanceTimersByTimeAsync(25_000)
    first.drop()

    // Six seconds without a socket: every new one fails to open.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(0)
      sockets.at(-1)!.dispatchEvent(new Event('error'))
      await vi.advanceTimersByTimeAsync(1500)
    }

    await expect(own).resolves.toBe('request timed out after 30s: hexbot.bots.list')
    const second = await resumeOn()

    expect(second.requests().map(request => request.method)).toEqual(['prompt.submit'])
    await vi.advanceTimersByTimeAsync(29_000)
    second.frame({ jsonrpc: '2.0', id: second.requests()[0]?.id, result: { ok: true } })
    await expect(outcome).resolves.toBe('answered')
    client.close()
  })

  it('keeps the link down when the new socket goes as soon as it is confirmed', async () => {
    vi.useFakeTimers()

    const client = makeClient()
    const first = await connected(client)
    const call = client.request<{ ok: boolean }>('hexbot.bots.update', { name: 'owl' })

    first.drop()
    await settle()
    const second = sockets.at(-1)!

    second.open()
    second.ready({ resumed: { complete: true, events: 0 } })
    second.drop()
    await settle()

    // Not up on a socket that is gone: it tries again, and the call goes out there.
    expect(client.linkState).toBe('down')
    expect(client.connectionState).toBe('open')
    await vi.advanceTimersByTimeAsync(5_000)
    const third = await resumeOn()

    expect(client.linkState).toBe('up')
    expect(third.requests().map(request => request.method)).toEqual(['hexbot.bots.update'])
    third.frame({ jsonrpc: '2.0', id: third.requests()[0]?.id, result: { ok: true } })
    await expect(call).resolves.toEqual({ ok: true })
    client.close()
  })

  it('keeps trying while the daemon cannot be reached, then gives up as a closed connection', async () => {
    vi.useFakeTimers()

    const client = makeClient({ resumeWindowMs: 5000 })
    const states: string[] = []

    client.onState(state => states.push(state))

    const first = await connected(client)
    const call = client.request('hexbot.bots.list')
    const failed = call.catch((error: Error) => error.message)

    first.drop()

    // Every new socket fails to open.
    for (let i = 0; i < 12 && client.connectionState === 'open'; i++) {
      await vi.advanceTimersByTimeAsync(0)
      sockets.at(-1)!.dispatchEvent(new Event('error'))
      await vi.advanceTimersByTimeAsync(1500)
    }

    expect(sockets.length).toBeGreaterThan(2)
    expect(client.connectionState).toBe('closed')
    expect(states.at(-1)).toBe('closed')
    await expect(failed).resolves.toBe('WebSocket closed')
  })

  it('does not resume into another daemon process or past events it missed', async () => {
    for (const refusal of [
      { replay_epoch: 'epoch-2', resumed: { complete: false, events: 0 } },
      { resumed: { complete: false, events: 0 } }
    ]) {
      const client = makeClient()
      const first = await connected(client)
      const call = client.request('hexbot.bots.list').catch((error: Error) => error.message)

      first.drop()
      await settle()

      const second = sockets.at(-1)!

      second.open()
      second.ready(refusal)
      await settle()

      // The owner reconnects from scratch and reads everything again.
      expect(client.connectionState).toBe('closed')
      await expect(call).resolves.toBe('WebSocket closed')
      expect(second.readyState).toBe(3)
    }
  })

  it.each([1012, 4401, 4403])('closes at once on close code %i', async code => {
    const client = makeClient()
    const first = await connected(client)
    const before = sockets.length

    first.drop(code)
    await settle()

    expect(client.connectionState).toBe('closed')
    expect(sockets.length).toBe(before)
  })

  it('closes as before when the daemon is older or nobody can reopen', async () => {
    const old = makeClient()
    const first = await connected(old, { resume: undefined })

    first.drop()
    expect(old.connectionState).toBe('closed')

    const alone = makeClient({ reopen: undefined })
    const second = await connected(alone)

    second.drop()
    expect(alone.connectionState).toBe('closed')
  })

  it('gives up when the owner has no address to offer', async () => {
    const client = makeClient({ reopen: () => Promise.resolve(null) })
    const first = await connected(client)

    first.drop()
    await settle()

    expect(client.connectionState).toBe('closed')
  })

  it('stops resuming when it is closed', async () => {
    const client = makeClient()
    const first = await connected(client)

    first.drop()
    client.close()
    await settle()

    expect(client.connectionState).toBe('closed')
    // A socket that opens late is dropped, not adopted.
    sockets.at(-1)!.open()
    sockets.at(-1)!.ready({ resumed: { complete: true, events: 0 } })
    await settle()
    expect(client.connectionState).toBe('closed')
  })

  it('replaces a socket that went silent, and one that does not answer a probe', async () => {
    vi.useFakeTimers()

    // Nothing answers anywhere, so only time can judge the socket.
    let reachable = false

    const client = makeClient({
      heartbeatDeadlineMs: 10_000,
      heartbeatIntervalMs: 4000,
      reopen: () => (reachable ? Promise.resolve('ws://daemon.test/api/ws?ticket=t1') : Promise.reject(new Error('offline')))
    })

    const first = await connected(client)

    await vi.advanceTimersByTimeAsync(8000)
    expect(client.linkState).toBe('up')
    // Something arrived: every ping before it is answered.
    first.event('message.delta', 5)
    // A ping goes out at 12 s; ten seconds without anything after it is too long.
    await vi.advanceTimersByTimeAsync(12_000)
    expect(client.linkState).toBe('up')
    await vi.advanceTimersByTimeAsync(4000)
    expect(client.linkState).toBe('down')

    reachable = true
    await vi.advanceTimersByTimeAsync(400)

    const second = sockets.at(-1)!

    second.open()
    second.ready({ resumed: { complete: true, events: 0 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(client.linkState).toBe('up')

    // The network changed: ask now instead of waiting for the heartbeat.
    client.probe(3000)
    await vi.advanceTimersByTimeAsync(2000)
    second.frame({ jsonrpc: '2.0', id: 'heartbeat-x', result: { pong: true } })
    await vi.advanceTimersByTimeAsync(2000)
    expect(client.linkState).toBe('up')

    reachable = false
    client.probe(3000)
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.linkState).toBe('down')
    client.close()
  })

  it('replaces a socket whose first missed ping the daemon answers elsewhere', async () => {
    vi.useFakeTimers()

    const client = makeClient({ heartbeatDeadlineMs: 10_000, heartbeatIntervalMs: 4000 })

    await connected(client)
    await vi.advanceTimersByTimeAsync(6400)
    expect(client.linkState).toBe('up')
    await vi.advanceTimersByTimeAsync(200)
    expect(client.linkState).toBe('down')
    client.close()
  })

  it('never takes a probe waiting behind an upload for a dead socket', async () => {
    vi.useFakeTimers()

    const client = makeClient()
    const first = await connected(client)

    await vi.advanceTimersByTimeAsync(1000)
    // An upload is leaving; the probe's ping waits behind it.
    first.bufferedAmount = 500_000
    client.probe(3000)
    first.bufferedAmount = 200_000
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.linkState).toBe('up')

    // One that does not move is no sign of life.
    client.probe(3000)
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.linkState).toBe('down')
    client.close()
  })

  describe('a call on a socket that went quiet', () => {
    const pong = (socket: FakeWebSocket) =>
      socket.frame({ id: JSON.parse(socket.sent.findLast(data => data.includes('gateway.ping'))!).id, result: {} })

    /** A connection that knows its round trip, then hears nothing for a while. */
    async function quiet(roundTripMs: number, options: Parameters<typeof makeClient>[0] = {}) {
      vi.useFakeTimers()

      const client = makeClient({ heartbeatDeadlineMs: 10_000, heartbeatIntervalMs: 4000, ...options })
      const socket = await connected(client)

      await vi.advanceTimersByTimeAsync(roundTripMs)
      pong(socket)
      await vi.advanceTimersByTimeAsync(1500)

      return { client, socket }
    }

    it('replaces a dead one in about a second, with the address that proved it dead', async () => {
      const { client, socket } = await quiet(4)
      const sent = client.request('prompt.submit', { text: 'Hello' })

      // The ping goes ahead of the call.
      expect(socket.sent.slice(-2).map(data => JSON.parse(data).method)).toEqual(['gateway.ping', 'prompt.submit'])
      await vi.advanceTimersByTimeAsync(990)
      expect(client.linkState).toBe('up')
      await vi.advanceTimersByTimeAsync(40)
      expect(client.linkState).toBe('down')

      const next = await resumeOn()

      expect(addresses).toHaveLength(1)
      expect(next.requests()).toEqual(socket.requests())
      next.frame({ id: next.requests()[0]!.id, result: 'sent' })
      await expect(sent).resolves.toBe('sent')
      client.close()
    })

    it('gives a far one the time a lost packet takes', async () => {
      const { client, socket } = await quiet(300)
      const answer = client.request('hexbot.info')

      await vi.advanceTimersByTimeAsync(2400)
      expect(client.linkState).toBe('up')
      pong(socket)
      socket.frame({ id: socket.requests()[0]!.id, result: 'late' })
      await expect(answer).resolves.toBe('late')
      await vi.advanceTimersByTimeAsync(1000)
      expect(client.linkState).toBe('up')
      client.close()
    })

    it('checks a socket that died right after it answered a ping', async () => {
      const { client, socket } = await quiet(4)

      const pings = () => socket.sent.filter(data => data.includes('gateway.ping')).length
      const before = pings()

      // The heartbeat's ping is answered; the computer sleeps and wakes.
      await vi.advanceTimersByTimeAsync(6500)
      expect(pings()).toBe(before + 1)
      pong(socket)
      await vi.advanceTimersByTimeAsync(300)
      client.probe()
      await vi.advanceTimersByTimeAsync(1100)
      expect(client.linkState).toBe('down')
      client.close()
    })

    it('leaves the socket to the heartbeat while the daemon answers nowhere', async () => {
      const reopen = vi.fn(() => Promise.reject(new Error('offline')))
      const { client } = await quiet(4, { reopen })

      client.request('hexbot.info').catch(() => undefined)
      await vi.advanceTimersByTimeAsync(5000)
      expect(reopen).toHaveBeenCalled()
      expect(client.linkState).toBe('up')
      client.close()
      reopen.mockClear()
      await vi.advanceTimersByTimeAsync(5000)
      expect(reopen).not.toHaveBeenCalled()
    })

    it('checks once for a burst, and not at all while events arrive or an upload leaves', async () => {
      const { client, socket } = await quiet(4)
      const pings = () => socket.sent.filter(data => data.includes('gateway.ping')).length
      const before = pings()

      client.request('a').catch(() => undefined)
      client.request('b').catch(() => undefined)
      expect(pings()).toBe(before + 1)
      pong(socket)
      client.request('c').catch(() => undefined)
      expect(pings()).toBe(before + 1)

      // Its ping would wait behind the upload, and prove nothing.
      client.request('upload', { data: 'x'.repeat(20_000) }).catch(() => undefined)
      await vi.advanceTimersByTimeAsync(1500)
      client.request('d').catch(() => undefined)
      expect(pings()).toBe(before + 1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(addresses).toHaveLength(0)
      expect(client.linkState).toBe('up')
      client.close()
    })
  })

  it.each(['prompt.submit', 'hexbot.rooms.send'])('gives %s sent near expiry time to reconnect', async method => {
    vi.useFakeTimers()
    const client = makeClient({ resumeWindowMs: 4000 })
    const first = await connected(client)
    first.drop()
    await vi.advanceTimersByTimeAsync(3900)
    const outcome = client.request(method, { input_id: 'keep', text: 'hi' })
    // The old socket times out while opening. Only a later attempt works.
    await vi.advanceTimersByTimeAsync(1000)
    const second = await resumeOn()
    expect(second.requests()).toMatchObject([{ method, params: { input_id: 'keep' } }])
    second.frame({ id: second.requests()[0]!.id, result: 'sent' })
    await expect(outcome).resolves.toBe('sent')
    client.close()
  })

  it('gives up within the resume window even when a new socket never opens', async () => {
    vi.useFakeTimers()

    const client = makeClient({ resumeWindowMs: 4000 })
    const first = await connected(client)

    first.drop()
    // The new socket stalls in its handshake: no open, no error.
    await vi.advanceTimersByTimeAsync(4001)
    expect(client.connectionState).toBe('closed')
    client.close()
  })

  it('never extends the same outage twice, even across a brief sleep', async () => {
    vi.useFakeTimers()
    const client = makeClient({ resumeWindowMs: 4000 })
    const first = await connected(client)
    first.drop()
    await vi.advanceTimersByTimeAsync(3000)
    const one = client.request('prompt.submit').catch(() => 'unconfirmed')
    client.suspend()
    await vi.advanceTimersByTimeAsync(2000)
    client.probe()
    const two = client.request('hexbot.rooms.send').catch(() => 'unconfirmed')
    await vi.advanceTimersByTimeAsync(2001)
    expect(client.connectionState).toBe('closed')
    await expect(Promise.all([one, two])).resolves.toEqual(['unconfirmed', 'unconfirmed'])
  })

  it('never takes a slow clock for a dead socket', async () => {
    vi.useFakeTimers()

    const client = makeClient({ heartbeatDeadlineMs: 10_000, heartbeatIntervalMs: 4000 })
    const socket = await connected(client)
    const pings = () => socket.sent.filter(data => data.includes('gateway.ping')).length

    // A hidden tab: its timers run once a minute, and the daemon answers
    // each ping the moment it is sent.
    for (let minute = 0; minute < 5; minute++) {
      await vi.advanceTimersByTimeAsync(4000)
      socket.frame({ jsonrpc: '2.0', id: `heartbeat-${pings()}`, result: { pong: true } })
      vi.setSystemTime(Date.now() + 60_000)
    }

    await vi.advanceTimersByTimeAsync(4000)
    expect(client.linkState).toBe('up')
    expect(client.connectionState).toBe('open')

    // A computer that slept: the ping from before went unanswered all night.
    vi.setSystemTime(Date.now() + 8 * 3600_000)
    await vi.advanceTimersByTimeAsync(4000)
    expect(client.linkState).toBe('down')
    client.close()
  })

  it('takes an upload still leaving as a sign of life', async () => {
    vi.useFakeTimers()

    const client = makeClient({ heartbeatDeadlineMs: 10_000, heartbeatIntervalMs: 4000 })
    const socket = await connected(client)

    socket.bufferedAmount = 700_000

    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(4000)
      socket.bufferedAmount -= 100_000
    }

    expect(client.linkState).toBe('up')
    client.close()
  })

  it('keeps the long deadline for a daemon that sends large answers whole', async () => {
    vi.useFakeTimers()

    const client = makeClient({ heartbeatDeadlineMs: undefined, heartbeatIntervalMs: undefined })
    const states: string[] = []

    client.onState(state => states.push(state))
    await connected(client, { resume: undefined })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(states.at(-1)).toBe('open')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(states.at(-1)).toBe('closed')
  })
})

describe('large frames in pieces', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    sockets = FakeWebSocket.instances
    addresses = []
  })

  const answer = (id: string, text: string) => strToU8(`${JSON.stringify({ jsonrpc: '2.0', id, result: { text } })}\n`)

  it('puts a compressed answer back together', async () => {
    const client = makeClient()
    const socket = await connected(client)
    const read = client.request<{ text: string }>('hexbot.sections.open', { id: 'chat' })
    const text = 'Grüße, 世界 — and a long history. '.repeat(400)

    for (const part of pieces(7, gzipSync(answer('r1', text)), 2, 300)) {
      socket.bytes(part)
    }

    await expect(read).resolves.toEqual({ text })
    client.close()
  })

  it('keeps frames in the order their last piece arrived', async () => {
    const client = makeClient()
    const socket = await connected(client)
    const order: string[] = []

    client.onEvent(event => event.type !== 'gateway.ready' && order.push(event.type))

    const read = client.request<{ text: string }>('hexbot.sections.open', { id: 'chat' }).then(() => order.push('answer'))
    const parts = pieces(1, answer('r1', 'x'.repeat(5000)), 0, 1000)

    socket.event('before', 1)
    parts.slice(0, -1).forEach(part => socket.bytes(part))
    socket.bytes(parts.at(-1)!)
    socket.event('after', 2)
    await read

    expect(order).toEqual(['before', 'after', 'answer'])
    client.close()
  })

  it('lets two answers arrive interleaved', async () => {
    const client = makeClient()
    const socket = await connected(client)
    const a = client.request<{ text: string }>('a')
    const b = client.request<{ text: string }>('b')
    const first = pieces(1, answer('r1', 'a'.repeat(3000)), 0, 1000)
    const second = pieces(2, answer('r2', 'b'.repeat(3000)), 0, 1000)

    for (let i = 0; i < Math.max(first.length, second.length); i++) {
      first[i] && socket.bytes(first[i])
      second[i] && socket.bytes(second[i])
    }

    await expect(a).resolves.toEqual({ text: 'a'.repeat(3000) })
    await expect(b).resolves.toEqual({ text: 'b'.repeat(3000) })
    client.close()
  })

  it('tells the daemon how much of a background answer has arrived', async () => {
    const client = makeClient()
    const socket = await connected(client)

    const read = client.request<{ text: string }>('hexbot.sections.history', { id: 'chat' }, undefined, undefined, {
      background: true
    })

    expect(socket.requests().at(-1)?.background).toBe(true)

    const body = answer('r1', 'h'.repeat(200_000))
    const parts = pieces(3, body, 4, 16_384)

    parts.forEach(part => socket.bytes(part))
    await read

    const reports = socket
      .requests()
      .filter(request => request.method === 'gateway.received')
      .map(request => request.params.background)

    // Every 64 KB, and at the end.
    expect(reports).toEqual([65_536, 131_072, 196_608, body.length])
    // A report is not a request: it has no id and nothing answers it.
    expect(socket.requests().find(request => request.method === 'gateway.received')?.id).toBeUndefined()
    client.close()
  })

  it('drops half an answer with its socket and gets it again on the next', async () => {
    const client = makeClient()
    const first = await connected(client)
    const read = client.request<{ text: string }>('hexbot.sections.open', { id: 'chat' })
    const parts = pieces(1, answer('r1', 'x'.repeat(5000)), 0, 1000)

    first.bytes(parts[0]!)
    first.drop()

    const second = await resumeOn()

    expect(second.requests().map(request => request.method)).toEqual(['hexbot.sections.open'])
    // The same stream number on a new socket is a new stream.
    parts.forEach(part => second.bytes(part))
    await expect(read).resolves.toEqual({ text: 'x'.repeat(5000) })
    client.close()
  })
})

describe('reads sent ahead of being asked', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    sockets = FakeWebSocket.instances
    addresses = []
  })

  const ahead = [
    { method: 'hexbot.info' },
    { method: 'hexbot.rooms.list', params: { include_archived: true, kind: 'all' } }
  ]

  async function opened(client: JsonRpcGatewayClient) {
    const opening = client.connect('ws://daemon.test/api/ws?ticket=t0')
    const socket = sockets.at(-1)!

    socket.open()
    await opening

    return socket
  }

  it('go out the moment the socket opens, and the app\'s own call takes the answer', async () => {
    const client = makeClient({ anticipate: ahead })
    const socket = await opened(client)

    // Before gateway.ready, before anything was asked.
    expect(socket.requests().map(request => request.method)).toEqual([
      'hexbot.info',
      'hexbot.rooms.list'
    ])
    socket.ready()
    socket.frame({ jsonrpc: '2.0', id: 'r1', result: { version: '1' } })
    socket.frame({ jsonrpc: '2.0', id: 'r2', result: { rooms: [] } })

    // However the params are written.
    await expect(client.request('hexbot.rooms.list', { kind: 'all', include_archived: true })).resolves.toEqual({ rooms: [] })
    await expect(client.request('hexbot.info')).resolves.toEqual({ version: '1' })
    expect(socket.requests()).toHaveLength(2)

    // Once: asking again is a fresh read.
    const again = client.request('hexbot.info')

    expect(socket.requests()).toHaveLength(3)
    socket.frame({ jsonrpc: '2.0', id: 'r3', result: { version: '2' } })
    await expect(again).resolves.toEqual({ version: '2' })
    client.close()
  })

  it('a call made before the answer arrived waits for that answer', async () => {
    const client = makeClient({ anticipate: ahead })
    const socket = await opened(client)
    const info = client.request('hexbot.info')

    expect(socket.requests()).toHaveLength(2)
    socket.frame({ jsonrpc: '2.0', id: 'r1', result: { version: '1' } })
    await expect(info).resolves.toEqual({ version: '1' })
    client.close()
  })

  it('an event after the answer makes the app ask again', async () => {
    const client = makeClient({ anticipate: ahead })
    const socket = await opened(client)

    socket.ready()
    socket.frame({ jsonrpc: '2.0', id: 'r1', result: { version: '1' } })
    socket.frame({ jsonrpc: '2.0', id: 'r2', result: { rooms: [] } })
    socket.event('hexbot.rooms.changed', 12, {}, '')

    const rooms = client.request('hexbot.rooms.list', { include_archived: true, kind: 'all' })

    expect(socket.requests().at(-1)?.id).toBe('r3')
    socket.frame({ jsonrpc: '2.0', id: 'r3', result: { rooms: ['new'] } })
    await expect(rooms).resolves.toEqual({ rooms: ['new'] })
    client.close()
  })

  it('a different call, or one with its own timeout, is never answered early', async () => {
    const client = makeClient({ anticipate: ahead })
    const socket = await opened(client)

    socket.frame({ jsonrpc: '2.0', id: 'r1', result: { version: '1' } })
    socket.frame({ jsonrpc: '2.0', id: 'r2', result: { rooms: [] } })
    void client.request('hexbot.rooms.list', { include_archived: false, kind: 'all' }).catch(() => {})
    void client.request('hexbot.info', {}, 5000).catch(() => {})

    expect(socket.requests().map(request => request.id)).toEqual(['r1', 'r2', 'r3', 'r4'])
    client.close()
  })

  it('a failed early answer falls back to asking', async () => {
    const client = makeClient({ anticipate: ahead })
    const socket = await opened(client)

    socket.frame({ jsonrpc: '2.0', id: 'r1', error: { code: 5000, message: 'not yet' } })

    const info = client.request('hexbot.info')

    await settle()
    expect(socket.requests().at(-1)).toMatchObject({ id: 'r3', method: 'hexbot.info' })
    socket.frame({ jsonrpc: '2.0', id: 'r3', result: { version: '1' } })
    await expect(info).resolves.toEqual({ version: '1' })
    client.close()
  })

  describe('read reports', () => {
    const acks = (socket: FakeWebSocket) =>
      socket.sent.map(data => JSON.parse(data)).filter(frame => frame.method === 'gateway.ack')

    it('tells a daemon that reads reports how many messages arrived, pieces included', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const socket = await connected(client, { flow: true })

      // gateway.ready is the first message; the report waits a moment for more.
      expect(acks(socket)).toEqual([])
      vi.advanceTimersByTime(100)
      expect(acks(socket).map(ack => ack.params.n)).toEqual([1])
      expect(acks(socket)[0].id).toBeUndefined()

      socket.event('message.delta', 1, { text: 'a' })

      for (const part of pieces(7, strToU8('"' + 'x'.repeat(3000) + '"'), 0)) {
        socket.bytes(part)
      }

      vi.advanceTimersByTime(100)
      expect(acks(socket).at(-1).params.n).toBe(1 + 1 + 4)

      // A burst reports at once, without waiting for the timer.
      socket.event('message.delta', 2, { text: 'y'.repeat(9000) })
      expect(acks(socket).at(-1).params.n).toBe(7)
      client.close()
    })

    it('never reports to a daemon that does not read them', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const socket = await connected(client)

      socket.event('message.delta', 1, { text: 'y'.repeat(9000) })
      vi.advanceTimersByTime(100)
      expect(acks(socket)).toEqual([])
      client.close()
    })

    it('counts again from the start on a new socket', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const first = await connected(client, { flow: true })

      first.event('message.delta', 1, { text: 'a' })
      first.drop()
      vi.advanceTimersByTime(100)
      expect(acks(first)).toEqual([])

      const second = await resumeOn()

      second.ready({ flow: true, resumed: { complete: true, events: 0 } })
      vi.advanceTimersByTime(100)
      expect(acks(second).at(-1).params.n).toBe(2)
      client.close()
    })
  })
})
