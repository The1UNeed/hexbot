import { IDBFactory } from 'fake-indexeddb'

import { useConnection } from '../stores/connection'

import * as computer from './computer-endpoint'
import { ConnectionSupervisor } from './connection'
import * as events from './events'
import { activeRpc } from './rpc'

/**
 * A daemon that resumes: its sockets say so in `gateway.ready`, and one
 * opened with `resume=` in its address confirms, or refuses, to continue.
 */
class FakeSocket extends EventTarget {
  static epoch = 'e1'
  /** Whether a resuming socket is told every event since is still held. */
  static complete = true

  readyState: number = WebSocket.CONNECTING
  sent: { id?: string; key?: string; method: string }[] = []

  constructor(readonly url: string) {
    super()
    queueMicrotask(() => {
      const resume = new URL(url).searchParams.get('resume')

      this.readyState = WebSocket.OPEN
      this.dispatchEvent(new Event('open'))
      this.frame({
        method: 'event',
        params: {
          type: 'gateway.ready',
          payload: {
            heartbeat: true,
            replay_epoch: FakeSocket.epoch,
            resume: true,
            seq: 10,
            ...(resume && {
              resumed: {
                complete: FakeSocket.complete && resume.startsWith(`${FakeSocket.epoch}.`),
                events: 0
              }
            })
          }
        }
      })
    })
  }

  frame(body: Record<string, unknown>) {
    this.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ jsonrpc: '2.0', ...body }) })
    )
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) {
      return
    }

    this.readyState = WebSocket.CLOSED
    this.dispatchEvent(new CloseEvent('close'))
  }

  /** The link went away under an open socket. */
  drop() {
    this.readyState = WebSocket.CLOSED
    this.dispatchEvent(new CloseEvent('close', { code: 1006 }))
  }

  send(data: string) {
    const request = JSON.parse(data) as { id?: string; key?: string; method: string }

    this.sent.push(request)

    if (request.id !== undefined) {
      queueMicrotask(() => this.frame({ id: request.id, result: {} }))
    }
  }
}

const target = {
  kind: 'remote' as const,
  host: 'daemon.test',
  port: 443,
  tls: true,
  deviceToken: 'token'
}

function daemon() {
  const sockets: FakeSocket[] = []
  let tickets = 0

  const fetch = vi.fn<typeof globalThis.fetch>(async url => {
    if (String(url).endsWith('/api/auth/ws-ticket')) {
      tickets += 1

      return new Response(`{"ticket":"t${tickets}"}`)
    }

    return new Response('')
  })

  const supervisor = new ConnectionSupervisor({
    fetch,
    socketFactory: url => {
      const socket = new FakeSocket(url)

      sockets.push(socket)

      return socket as unknown as WebSocket
    }
  })

  return { fetch, sockets, supervisor, tickets: () => tickets }
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  FakeSocket.epoch = 'e1'
  FakeSocket.complete = true
  useConnection.setState({ connects: 0, link: 'up', status: 'idle' })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('replaces a dropped socket under the same connection', async () => {
  const attach = vi.spyOn(events, 'attachEventRouting')
  const released = vi.spyOn(computer, 'connectionClosed')
  const offered = vi.spyOn(computer, 'offerThisComputer')
  const { fetch, sockets, supervisor, tickets } = daemon()

  await supervisor.start(target)

  const client = supervisor.rpc
  const connects = useConnection.getState().connects

  expect(useConnection.getState().status).toBe('connected')
  // The ticket is the only thing asked before the socket: no page is fetched first.
  expect(fetch).toHaveBeenCalledTimes(1)
  released.mockClear()
  offered.mockClear()

  const seen: string[] = []
  const off = useConnection.subscribe(state => seen.push(`${state.status}/${state.link}`))

  sockets[0]!.drop()

  // Still connected: the page, the daemon it knows and the client all stay.
  expect(useConnection.getState()).toMatchObject({ link: 'down', status: 'connected' })
  expect(useConnection.getState().daemon).not.toBeNull()
  expect(activeRpc()).toBe(client)
  // The daemon let go of this computer with the socket.
  expect(released).toHaveBeenCalledOnce()

  await vi.waitFor(() => expect(useConnection.getState().link).toBe('up'))
  off()

  expect(sockets).toHaveLength(2)
  expect(tickets()).toBe(2)
  expect(new URL(sockets[1]!.url).searchParams.get('resume')).toBe('e1.10')
  expect(new URL(sockets[1]!.url).searchParams.get('ticket')).toBe('t2')
  expect(supervisor.rpc).toBe(client)
  expect(client?.socketId).toBe(2)
  // Nothing was torn down or read again: events route as before.
  expect(attach).toHaveBeenCalledOnce()
  expect(seen.every(state => state.startsWith('connected/'))).toBe(true)
  expect(sockets[1]!.sent.map(request => request.method)).not.toContain('hexbot.info')
  // What belongs to one socket starts again.
  expect(useConnection.getState().connects).toBe(connects + 1)
  expect(offered).toHaveBeenCalledOnce()
  supervisor.stop()
})

it('reconnects from scratch when the daemon restarted meanwhile', async () => {
  const attach = vi.spyOn(events, 'attachEventRouting')
  const { sockets, supervisor } = daemon()

  await supervisor.start(target)

  const client = supervisor.rpc

  FakeSocket.epoch = 'e2'
  sockets[0]!.drop()

  await vi.waitFor(() => expect(useConnection.getState().status).toBe('reconnecting'))
  expect(useConnection.getState().link).toBe('up')
  expect(activeRpc()).toBeNull()

  await vi.waitFor(() => expect(useConnection.getState().status).toBe('connected'), {
    timeout: 4000
  })
  // A new connection: another client, routed and read from the start.
  expect(supervisor.rpc).not.toBe(client)
  expect(useConnection.getState().epoch).toBe('e2')
  expect(attach).toHaveBeenCalledTimes(2)
  expect(sockets.at(-1)!.sent.map(request => request.method)).toContain('hexbot.info')
  supervisor.stop()
})

it('reconnects from scratch when events were missed that the daemon no longer holds', async () => {
  const { sockets, supervisor } = daemon()

  await supervisor.start(target)
  FakeSocket.complete = false
  sockets[0]!.drop()

  await vi.waitFor(() => expect(useConnection.getState().status).toBe('reconnecting'))
  FakeSocket.complete = true
  await vi.waitFor(() => expect(useConnection.getState().status).toBe('connected'), {
    timeout: 4000
  })
  expect(sockets.at(-1)!.sent.map(request => request.method)).toContain('hexbot.info')
  supervisor.stop()
})

it('a refused ticket ends the wait for a new socket at once', async () => {
  const { fetch, sockets, supervisor } = daemon()

  await supervisor.start(target)
  fetch.mockImplementation(async () => new Response('', { status: 401 }))
  sockets[0]!.drop()

  // Not thirty seconds of trying: the device was revoked.
  await vi.waitFor(() => expect(useConnection.getState().status).toBe('unauthorized'), {
    timeout: 4000
  })
  expect(useConnection.getState().target).toBeNull()
  supervisor.stop()
})

it('asks the link whether it still works when the network changes', async () => {
  const { sockets, supervisor } = daemon()

  await supervisor.start(target)

  const before = sockets[0]!.sent.filter(request => request.method === 'gateway.ping').length

  supervisor.nudge()

  expect(sockets[0]!.sent.filter(request => request.method === 'gateway.ping')).toHaveLength(
    before + 1
  )
  supervisor.stop()
})
