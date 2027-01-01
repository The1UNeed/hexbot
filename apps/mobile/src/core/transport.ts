import type { DeviceRoutes, SocketTicket } from '@hermes/shared'
import {
  DeviceAuthError,
  firstAnswer,
  JsonRpcGatewayClient,
  readDeviceProofError
} from '@hermes/shared'
import * as Crypto from 'expo-crypto'
import { Platform } from 'react-native'
import { createProof, thumbprint, base64url, verifyIdentity } from './proof'
import { phoneName } from './phone-name'
import { proofKey } from './storage'
import { daemonAddress, CONNECT_ORIGIN, normalizeOrigin } from './links'
import type { ConnectStatus } from '../../../web/src/lib/types'
import type { SavedDaemon, ConnectDaemon, ConnectRoute } from './types'
export class RevokedError extends DeviceAuthError {
  constructor() {
    super('This device was revoked. Pair it again to connect.')
    this.name = 'RevokedError'
  }
}
export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}
export async function request<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, redirect: 'error' })
    const proofError = await readDeviceProofError(response)
    if (proofError) throw proofError
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      // Only a request made with a credential can find that credential revoked.
      if (response.status === 401 && new Headers(init.headers).has('Authorization'))
        throw new RevokedError()
      throw new HttpError(
        response.status,
        body.message || body.error || `The request failed, HTTP ${response.status}.`
      )
    }
    return body as T
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError')
      throw new Error('The daemon did not answer. Check its address and connection.')
    throw error
  } finally {
    clearTimeout(timer)
  }
}
export async function proofHeaders(
  method: string,
  url: string,
  token?: string
): Promise<Record<string, string>> {
  return {
    DPoP: createProof(await proofKey(), method, url, Crypto.randomUUID(), token),
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  }
}
export async function pair(
  origin: string,
  code: string
): Promise<{ daemon: SavedDaemon; token: string }> {
  const url = `${origin}/hexbot/pair`
  const result = await request<{ device_token: string; device_id: string; daemon_name: string }>(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await proofHeaders('POST', url)) },
      body: JSON.stringify({
        code: code.trim(),
        device_name: phoneName(),
        platform: Platform.OS
      })
    }
  ).catch(error => {
    if (error instanceof HttpError && error.status === 401)
      throw new Error('That pairing code is wrong or expired.')
    throw error
  })
  if (!result.device_token || !result.device_id)
    throw new Error('The daemon did not return a device credential.')
  return {
    daemon: {
      id: Crypto.randomUUID(),
      name: result.daemon_name,
      origin,
      kind: 'local',
      remote: null,
      deviceId: result.device_id
    },
    token: result.device_token
  }
}
async function checkIdentity(origin: string, id: string, pinnedKey?: string) {
  const nonce = base64url(Crypto.getRandomBytes(32))
  const body = await request<Record<string, unknown>>(
    `${origin}/api/connect/identity?nonce=${nonce}`,
    { credentials: 'omit' },
    5000
  )
  const key = pinnedKey ?? body.public_key
  if (typeof key !== 'string' || !key) throw new Error('The daemon has no identity key.')
  verifyIdentity(origin, id, key, nonce, body)
  return key
}

/** Pin the identity from the paired address. The tunnel must prove the same identity. */
export async function verifyTunnel(local: string, status: ConnectStatus): Promise<ConnectRoute> {
  const { daemon_id: id, tunnel_hostname: host } = status
  if (!status.registered || !id || !host || !/^[a-z0-9.-]+$/i.test(host))
    throw new Error('The daemon has no Hex Connect address yet.')
  if (status.identity_error) throw new Error(status.identity_error)
  const origin = normalizeOrigin(`https://${host}`)
  const identityKey = await checkIdentity(local, id)
  await checkIdentity(origin, id, identityKey)
  return { id, origin, identityKey }
}

export async function connectGrant(
  daemon: ConnectDaemon,
  session: string
): Promise<{ daemon: SavedDaemon; token: string }> {
  const grant = await request<{
    grant: string
    daemon: { host: string; port: number; tls: boolean }
  }>(`${CONNECT_ORIGIN}/api/daemons/${encodeURIComponent(daemon.id)}/grant`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jkt: thumbprint(await proofKey()) })
  })
  const target = grant.daemon
  const origin = daemonAddress({
    ...daemon,
    address: target
      ? `${target.tls ? 'https' : 'http'}://${target.host}:${target.port}`
      : daemon.address
  })
  if (daemon.identity_key) await checkIdentity(origin, daemon.id, daemon.identity_key)
  const url = `${origin}/auth/password-login`
  const password = `cg_${grant.grant}`
  const login = await request<{ device_token: string; device_id: string; daemon_name: string }>(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await proofHeaders('POST', url, password))
      },
      body: JSON.stringify({
        provider: 'hexbot',
        username: phoneName(),
        password
      })
    }
  ).catch(error => {
    // The grant is a one-time sign-in, not a device credential that can be revoked.
    if (error instanceof RevokedError)
      throw new Error('The daemon refused the Hex Connect sign-in. Choose it again.')
    throw error
  })
  if (!login.device_token || !login.device_id)
    throw new Error('The daemon did not return a device credential.')
  return {
    daemon: {
      id: Crypto.randomUUID(),
      name: login.daemon_name,
      origin,
      kind: 'connect',
      deviceId: login.device_id
    },
    token: login.device_token
  }
}
/** The socket's address with a one-time ticket: every socket needs a new one. */
export async function gatewayAddress(
  daemon: SavedDaemon,
  token: string,
  timeoutMs?: number,
  routes?: DeviceRoutes,
  retry = false
): Promise<string> {
  const mint = async (address: string) => {
    const url = address + '/api/auth/ws-ticket'
    const limit = daemon.remote && address === daemon.origin ? 2000 : timeoutMs
    const ask = async (limitMs = limit) =>
      request<SocketTicket>(
        url,
        { method: 'POST', headers: await proofHeaders('POST', url, token) },
        limitMs
      )
    const result = await (retry || timeoutMs !== undefined ? firstAnswer(ask) : ask())
    // A local-only choice also applies to routes advertised on a live socket.
    if (
      daemon.kind === 'local' &&
      daemon.remote !== undefined &&
      Array.isArray(result.routes?.origins)
    ) {
      result.routes.origins = result.routes.origins.filter(
        route =>
          typeof route === 'string' &&
          (route.startsWith('http://') || route === daemon.remote?.origin)
      )
    }
    return result
  }
  const dial = async () => {
    if (!routes) return { origin: daemon.origin, ticket: (await mint(daemon.origin)).ticket }
    return routes.dial(
      daemon.origin,
      mint,
      async (address, hints) => {
        const nonce = base64url(Crypto.getRandomBytes(32))
        const body = await request<Record<string, unknown>>(
          address +
            '/api/connect/identity?route=' +
            encodeURIComponent(hints.lan_check ?? '1') +
            '&nonce=' +
            nonce,
          { credentials: 'omit' },
          950
        )
        verifyIdentity(address, hints.id, hints.identity_key, nonce, body)
      },
      retry
    )
  }
  const { origin, ticket } = await dial().catch(async error => {
    // Session route keys expire on restart. Away from home, verify the saved
    // tunnel against the durable key before sending anything but a challenge.
    const remote = daemon.remote
    if (error instanceof DeviceAuthError || !remote || daemon.kind !== 'local') throw error
    if (
      !remote.identityKey ||
      !remote.id ||
      !remote.origin.startsWith('https://') ||
      normalizeOrigin(remote.origin) !== remote.origin
    )
      throw error
    await checkIdentity(remote.origin, remote.id, remote.identityKey)
    return { origin: remote.origin, ticket: (await mint(remote.origin)).ticket }
  })
  if (!ticket) throw new Error('The daemon did not return a connection ticket.')
  const ws = new URL('/api/ws', origin)
  ws.protocol = ws.protocol === 'https:' ? 'wss:' : 'ws:'
  ws.searchParams.set('ticket', ticket)
  return ws.href
}
export async function openGateway(
  client: JsonRpcGatewayClient,
  daemon: SavedDaemon,
  token: string,
  routes?: DeviceRoutes,
  retry = false
): Promise<void> {
  const address = await gatewayAddress(daemon, token, undefined, routes, retry)
  let unsubscribe = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const ready = new Promise<void>((resolve, reject) => {
    unsubscribe = client.on('gateway.ready', () => resolve())
    timer = setTimeout(
      () => reject(new Error('The daemon connection did not become ready.')),
      15000
    )
  })
  try {
    await Promise.all([client.connect(address), ready])
  } finally {
    unsubscribe()
    clearTimeout(timer)
  }
}
