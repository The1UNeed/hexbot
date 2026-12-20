import { once } from 'node:events'
import { createConnection } from 'node:net'
import { describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'

import { forwardApp } from './app-tunnel'

describe('VM app forwarding', () => {
  it('keeps each TCP connection separate and closes the listener with the preview', async () => {
    const remote = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(remote, 'listening')
    const address = remote.address()
    if (typeof address === 'string' || !address) throw new Error('Missing listening port')
    const path = '/api/app-tunnel/' + 'a'.repeat(32)
    remote.on('connection', (socket, request) => {
      expect(request.url).toBe(path)
      socket.on('message', data => socket.send(data))
    })
    const tunnel = await forwardApp(`http://127.0.0.1:${address.port}${path}`)
    const { hostname, port } = new URL(tunnel.origin)
    const connect = () => createConnection({ host: hostname, port: Number(port) })
    try {
      expect(hostname).toBe('127.0.0.1')
      const sockets = [connect(), connect()]
      await Promise.all(sockets.map(async (socket, i) => {
        const payload = Buffer.from([0, i, 255])
        socket.write(payload)
        expect((await once(socket, 'data'))[0]).toEqual(payload)
      }))
      const closed = sockets.map(socket => once(socket, 'close'))
      tunnel.close()
      await Promise.all(closed)
      expect((await once(connect(), 'error'))[0].code).toBe('ECONNREFUSED')
    } finally {
      tunnel.close()
      remote.close()
    }
  })

  it('rejects unrelated endpoints', async () => {
    await expect(forwardApp('https://example.org/api/ws')).rejects.toThrow('Invalid app tunnel')
  })
})
