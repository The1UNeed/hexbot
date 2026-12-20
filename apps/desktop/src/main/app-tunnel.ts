import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { createWebSocketStream, WebSocket } from 'ws'

// Cookies span every port on 127.0.0.1. Keep Hexbot logins out of both
// ordinary HTTP traffic and app WebSocket handshakes.
const daemonCookie = /^\s*(?:__Host-|__Secure-)?hermes_session_at(?:_\d+)?\s*=/i

function appHeaders({ headers }: IncomingMessage) {
  const clean = { ...headers }
  if (clean.cookie) {
    clean.cookie = clean.cookie
      .split(/;\s*/)
      .filter(cookie => !daemonCookie.test(cookie))
      .join('; ')
    if (!clean.cookie) delete clean.cookie
  }
  if (clean['set-cookie']) {
    clean['set-cookie'] = clean['set-cookie'].filter(cookie => !daemonCookie.test(cookie))
    if (!clean['set-cookie'].length) delete clean['set-cookie']
  }
  return clean
}

/** One binary WebSocket to the daemon per HTTP request or app WebSocket. */
export async function forwardApp(endpoint: string) {
  const url = new URL(endpoint)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !/^\/api\/app-tunnel\/[a-f0-9]{32}$/.test(url.pathname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid app tunnel.')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  const connections = new Set<Socket>()
  const server = createServer()
  server.maxConnections = 32
  server.on('connection', local => {
    connections.add(local)
    local.on('error', () => local.destroy())
    local.on('close', () => connections.delete(local))
  })

  function forward(req: IncomingMessage, local: ServerResponse | Duplex) {
    if (req.headers.host !== authority) {
      local.destroy()
      return
    }
    const remote = new WebSocket(url, { handshakeTimeout: 45_000, perMessageDeflate: false })
    const stream = createWebSocketStream(remote)
    stream.on('error', () => local.destroy())
    const ping = setInterval(() => {
      if (remote.readyState === WebSocket.OPEN) remote.ping()
    }, 30_000)
    remote.once('close', () => clearInterval(ping))
    local.once('close', () => remote.terminate())
    const outgoing = request({
      method: req.method,
      path: req.url,
      headers: appHeaders(req),
      createConnection: () => stream
    })
    outgoing.on('error', () => local.destroy())
    return outgoing
  }
  server.on('request', (req, local) => {
    const outgoing = forward(req, local)
    if (!outgoing) return
    outgoing.on('response', reply => {
      reply.on('error', () => local.destroy())
      try {
        // An event stream can stay quiet after sending its headers.
        local.writeHead(reply.statusCode!, appHeaders(reply)).flushHeaders()
      } catch {
        local.destroy()
        return
      }
      reply.pipe(local)
    })
    req.pipe(outgoing)
  })
  server.on('upgrade', (req, local, head) => {
    const outgoing = forward(req, local)
    if (!outgoing) return
    outgoing.on('response', () => local.destroy())
    outgoing.on('upgrade', (reply, upstream, first) => {
      const headers = Object.entries(appHeaders(reply)).flatMap(([name, value]) =>
        [value].flat().map(item => name + ': ' + item + '\r\n')
      )
      local.write('HTTP/1.1 101 Switching Protocols\r\n' + headers.join('') + '\r\n')
      local.write(first)
      upstream.write(head)
      upstream.on('error', () => local.destroy())
      upstream.on('close', () => local.end())
      upstream.pipe(local).pipe(upstream)
    })
    outgoing.end()
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string')
        return reject(new Error('Could not open the app.'))
      resolve(address.port)
    })
  })
  const authority = '127.0.0.1:' + port
  return {
    origin: 'http://' + authority,
    close() {
      server.close()
      for (const socket of connections) socket.destroy()
    }
  }
}
