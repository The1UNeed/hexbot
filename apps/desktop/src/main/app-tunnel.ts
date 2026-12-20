import { createServer, type Socket } from 'node:net'
import { createWebSocketStream, WebSocket } from 'ws'

/** One binary WebSocket per TCP connection, including the app's own upgrades. */
export async function forwardApp(endpoint: string) {
  const url = new URL(endpoint)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !/^\/api\/app-tunnel\/[a-f0-9]{32}$/.test(url.pathname) ||
    url.username || url.password || url.search || url.hash
  ) throw new Error('Invalid app tunnel.')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  const connections = new Set<Socket>()
  const server = createServer(local => {
    connections.add(local)
    const remote = new WebSocket(url, { handshakeTimeout: 15_000, perMessageDeflate: false })
    const tunnel = createWebSocketStream(remote)
    local.on('error', () => local.destroy())
    local.on('close', () => {
      connections.delete(local)
      remote.terminate()
    })
    tunnel.on('error', () => local.destroy())
    tunnel.on('close', () => local.end())
    local.pipe(tunnel).pipe(local)
  })
  server.maxConnections = 32
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('Could not open the app.'))
      resolve(address.port)
    })
  })
  return {
    origin: `http://127.0.0.1:${port}`,
    close() {
      server.close()
      for (const socket of connections) socket.destroy()
    }
  }
}
