import { describe, expect, it, vi } from 'vitest'

import { approvalRespond, filesRead, vaultList, vaultSave } from './api'
import { HexbotRpcClient, NotConnectedError, setActiveRpc } from './rpc'

class FakeWebSocket extends EventTarget {
  readonly sent: string[] = []
  readyState: number = WebSocket.CONNECTING

  constructor() {
    super()
    queueMicrotask(() => {
      this.readyState = WebSocket.OPEN
      this.dispatchEvent(new Event('open'))
    })
  }

  close(): void {
    this.readyState = WebSocket.CLOSED
    this.dispatchEvent(new CloseEvent('close'))
  }

  send(data: string): void {
    this.sent.push(data)
    const request = JSON.parse(data) as { id: string }

    queueMicrotask(() => {
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } })
        })
      )
    })
  }
}

describe('HexbotRpcClient', () => {
  it('uses the shared JSON-RPC request and response framing', async () => {
    const socket = new FakeWebSocket()

    const rpc = new HexbotRpcClient('ws://localhost:8000/api/ws', {
      heartbeatIntervalMs: 0,
      socketFactory: () => socket as unknown as WebSocket
    })

    await rpc.connect()
    await expect(rpc.call('hexbot.ping', { value: 1 })).resolves.toEqual({ ok: true })
    expect(JSON.parse(socket.sent[0] ?? '')).toEqual({
      jsonrpc: '2.0',
      id: 'r1',
      method: 'hexbot.ping',
      params: { value: 1 },
      // Names the call across sockets, so one sent again runs once.
      key: expect.stringMatching(/^[0-9a-f]{18}:r1$/)
    })

    rpc.close()
  })
})

describe('calls between connections', () => {
  it('resolves a media read on the route that answered after reconnecting', async () => {
    const media_path = '/api/media/' + 'a'.repeat(32)

    const client = {
      httpOrigin: 'https://offline.test',
      call: async () => ({ media_path })
    }

    setActiveRpc(client as unknown as HexbotRpcClient)

    try {
      const read = filesRead('session', 'song.mp3')
      client.httpOrigin = 'https://relay.test:8443'
      expect((await read).mediaUrl).toBe(client.httpOrigin + media_path)

      const stale = filesRead('session', 'song.mp3')
      setActiveRpc({ httpOrigin: 'https://other.test' } as HexbotRpcClient)
      await expect(stale).rejects.toThrow('selected daemon changed')
    } finally {
      setActiveRpc(null)
    }
  })

  it('never hold a secret for the next daemon', async () => {
    setActiveRpc(null)
    const call = vi.fn().mockResolvedValue({})
    const save = vaultSave({ key: 'sk-12345678', title: 'OpenAI', type: 'api_key' })
    const answer = approvalRespond('s1', 'r1', 'once', { secret: 'sk-12345678' })
    const signIn = approvalRespond('s1', 'r2', 'once', { password: 'pw', username: 'alex' })
    const list = vaultList()

    const failed = Promise.all(
      [save, answer, signIn].map(sent => expect(sent).rejects.toBeInstanceOf(NotConnectedError))
    )

    // Another daemon connects: only the call without a secret goes to it.
    setActiveRpc({ call } as unknown as HexbotRpcClient)
    await failed
    await list
    expect(call.mock.calls.map(([method]) => method as string)).toEqual(['hexbot.vault.list'])
    setActiveRpc(null)
  })
})
