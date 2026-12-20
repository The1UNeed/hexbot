import { once } from 'node:events'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws'

import { forwardApp } from './app-tunnel'

describe('VM app forwarding', () => {
  it('isolates daemon cookies on HTTP and upgrades and releases the port on close', async () => {
    const app = createServer((req, res) => {
      res.setHeader('Set-Cookie', ['app=value', 'hermes_session_at_9119=forged'])
      res.end(req.headers.cookie)
    })
    const sockets = new WebSocketServer({ server: app })
    sockets.on('connection', (ws, req) => ws.send(req.headers.cookie ?? ''))
    app.listen(0, '127.0.0.1')
    const remote = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(remote, 'listening')
    const address = remote.address()
    const guest = app.address()
    if (!address || typeof address === 'string' || !guest || typeof guest === 'string')
      throw new Error('Missing port')
    const path = '/api/app-tunnel/' + 'a'.repeat(32)
    remote.on('connection', (socket, request) => {
      expect(request.url).toBe(path)
      const stream = createWebSocketStream(socket)
      const upstream = createConnection(guest.port, '127.0.0.1')
      stream.on('error', () => upstream.destroy())
      upstream.on('error', () => stream.destroy())
      stream.pipe(upstream).pipe(stream)
    })
    const tunnel = await forwardApp(`http://127.0.0.1:${address.port}${path}`)
    const headers = {
      cookie: 'hermes_session_at_9119=private; app=value; __Host-hermes_session_at=secret'
    }
    try {
      const response = await fetch(tunnel.origin, { headers })
      expect(await response.text()).toBe('app=value')
      expect(response.headers.getSetCookie()).toEqual(['app=value'])
      const ws = new WebSocket(tunnel.origin.replace('http:', 'ws:'), { headers })
      expect(String((await once(ws, 'message'))[0])).toBe('app=value')
      const closed = once(ws, 'close')
      tunnel.close()
      await closed
      const { hostname, port } = new URL(tunnel.origin)
      expect(hostname).toBe('127.0.0.1')
      expect((await once(createConnection(Number(port), hostname), 'error'))[0].code).toBe(
        'ECONNREFUSED'
      )
    } finally {
      tunnel.close()
      remote.close()
      sockets.close()
      app.close()
    }
  })

  it('rejects unrelated endpoints', async () => {
    await expect(forwardApp('https://example.org/api/ws')).rejects.toThrow('Invalid app tunnel')
  })
})
