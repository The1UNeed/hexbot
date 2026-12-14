/**
 * Connect sequence and reconnect supervisor (DESIGN.md, "Architecture").
 *
 *   1. `POST /api/auth/ws-ticket` with the device token as bearer (the browser
 *      cookie when the page came from the daemon), then open
 *      `/api/ws?ticket=<ticket>` within 30 seconds. The page never carries a
 *      credential.
 *   2. Wait for `gateway.ready`; keep its `replay_epoch`.
 *   3. Call `hexbot.info`, `hexbot.settings.get`, `hexbot.bots.list`.
 *
 * A socket that drops is first replaced underneath the connection: the client
 * mints another ticket, the daemon sends the events since the last one seen,
 * and calls still waiting go out again. Nothing here changes while that
 * works; the store's `link` says it is happening. Only when it fails for 30
 * seconds, or the daemon restarted, does the connection end and this
 * supervisor reconnect: backing off 1 s → 16 s forever, reset after 30 s of
 * stable connection. A 401 on the ws-ticket means the device was revoked: the
 * target is cleared and the connect screen takes over.
 */

import {
  buildHermesWebSocketUrl,
  DeviceAuthError,
  DeviceProofError,
  DeviceRoutes,
  isDeviceProofCode,
  type PairingReply,
  readDeviceProofError,
  type SocketTicket
} from '@hermes/shared'
import { gunzipSync } from 'fflate'

import { botsActions } from '../stores/bots'
import { prefetchChats } from '../stores/chat-prefetch'
import { connectionActions, invalidateConnectionReads } from '../stores/connection'
import { useHeartbeat } from '../stores/heartbeat'
import { useMe } from '../stores/me'
import { useRooms } from '../stores/rooms'
import { sectionsActions } from '../stores/sections'
import { settingsActions } from '../stores/settings'
import { uiActions } from '../stores/ui'
import { useUpdateRun } from '../stores/update-run'

import { connectionOpened, watchThisApp } from './app-reporter'
import { getBridge, type HexbotBridge } from './bridge'
import { connectionClosed, offerThisComputer, watchThisComputer } from './computer-endpoint'
import { verifyDaemonIdentity } from './daemon-identity'
import { DaemonIdentityError, DaemonUnreachableError } from './daemon-identity'
import { targetOrigin } from './daemon-origin'
import { authorizeCache, cacheScope, revokeCache, suspendCache } from './device-cache'
import { proofHeaders } from './dpop'
import { attachEventRouting } from './events'
import { clearPersonalState, keepRoster, restoreRoster, stopRosterWrites } from './roster-cache'
import { HexbotRpcClient, setActiveRpc } from './rpc'
import type { ConnectionTarget, DaemonInfo } from './types'

export { setLocalDaemonPort, targetOrigin } from './daemon-origin'

export const BACKOFF_MIN_MS = 1_000
export const BACKOFF_MAX_MS = 16_000
export const STABLE_RESET_MS = 30_000
const READY_TIMEOUT_MS = 15_000

/**
 * The reads every connection starts with (`hydrate`), sent as the socket
 * opens instead of one group after another. Each is a plain read, written
 * exactly as the stores ask for it; a store whose call differs simply asks.
 */
const FIRST_READS = [
  { method: 'hexbot.info' },
  { method: 'hexbot.settings.get' },
  { method: 'hexbot.memory.user.get' },
  { method: 'hexbot.bots.list' },
  { method: 'hexbot.rooms.list', params: { include_archived: true } },
  { method: 'hexbot.users.me' },
  { method: 'hexbot.sections.list', params: { include_archived: true } }
] as const

/**
 * How long a dropped socket is waited for before the connection ends. A far
 * daemon gets time for a network to come back. A daemon on this computer has
 * no network between it and the app: a socket that goes there means the
 * daemon stopped, and Reconnect now, which starts it again, should not wait.
 */
const RESUME_WINDOW_MS = 30_000
const LOCAL_RESUME_WINDOW_MS = 4_000

function onThisComputer(origin: string): boolean {
  try {
    const { hostname } = new URL(origin)

    return (
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      hostname === '::1' ||
      /^127(\.\d{1,3}){3}$/.test(hostname)
    )
  } catch {
    return false
  }
}

/**
 * How long each try at a ticket for a replacement socket may take. The first
 * is short: on a link that works a ticket takes a round trip or two, and a
 * request that sits on a dead connection never fails by itself.
 */
const REOPEN_TIMEOUTS_MS = [2_500, 4_000, 8_000]

export class UnauthorizedError extends DeviceAuthError {
  constructor(message = 'This device is not authorised by the daemon.') {
    super(message)
    this.name = 'UnauthorizedError'
  }
}

export class UnreachableError extends Error {
  constructor(message = 'Could not reach the daemon at that address.') {
    super(message)
    this.name = 'UnreachableError'
  }
}

export class InvalidCodeError extends Error {
  constructor(message = 'That pairing code is not valid or has expired.') {
    super(message)
    this.name = 'InvalidCodeError'
  }
}

export interface ConnectionDeps {
  bridge?: () => HexbotBridge | null
  fetch?: typeof globalThis.fetch
  socketFactory?: (url: string) => WebSocket
}

interface ReadyPayload {
  replay_epoch?: string
}

/**
 * Inside Electron the renderer origin is `hexbot-app://app`, which the daemon's
 * CORS policy rejects, so HTTP goes through the main process. Browsers use
 * `fetch` directly.
 */
function defaultFetch(deps: ConnectionDeps): typeof fetch {
  const bridge = (deps.bridge ?? getBridge)()

  if (!bridge?.httpFetch) {
    return globalThis.fetch
  }

  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers: Record<string, string> = {}

    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value
      })
    }

    const call = bridge.httpFetch(url, {
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers,
      method: init?.method
    })

    // The main process gives a request 30 seconds. A caller with less time
    // stops waiting here, and its next request gets a connection of its own.
    const signal = init?.signal

    const result = signal
      ? await Promise.race([
          call,
          new Promise<never>((_, reject) => {
            const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))

            if (signal.aborted) {
              abort()
            } else {
              signal.addEventListener('abort', abort, { once: true })
            }
          })
        ])
      : await call

    return new Response(result.text, {
      headers: result.headers,
      status: result.status,
      statusText: result.statusText
    })
  }
}

/**
 * Reach the daemon's `/` page. It never carries a credential (any local
 * process could fetch it); the credential is the device token, or the
 * same-origin cookie, when a ticket is minted.
 */
export async function probeDaemon(origin: string, deps: ConnectionDeps = {}): Promise<void> {
  const doFetch = deps.fetch ?? defaultFetch(deps)

  try {
    await doFetch(`${origin}/`, { cache: 'no-store', credentials: 'same-origin' })
  } catch (error) {
    throw new UnreachableError(error instanceof Error ? error.message : String(error))
  }
}

/** The first address to arrive; if none does, the first reason why. */
function firstTicket(tries: Promise<string>[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let failed = 0
    let reason: unknown

    for (const attempt of tries) {
      attempt.then(resolve, error => {
        reason ??= error
        failed += 1

        if (failed === tries.length) {
          reject(reason)
        }
      })
    }
  })
}

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UnreachableError(message)), ms)
  })

  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** Bearer token used for HTTP calls against a gated daemon. */
async function bearerToken(target: ConnectionTarget, deps: ConnectionDeps): Promise<string> {
  if (target.kind === 'remote') {
    return target.deviceToken
  }

  const bridge = (deps.bridge ?? getBridge)()

  if (!bridge && typeof window !== 'undefined' && targetOrigin(target) === window.location.origin) {
    return ''
  }

  const token = await bridge?.daemon.localToken()

  if (!token) {
    throw new UnauthorizedError('The local daemon requires a device token but none is stored.')
  }

  return token
}

async function mintTicket(
  origin: string,
  bearer: string,
  remote: boolean,
  deps: ConnectionDeps,
  timeoutMs?: number
): Promise<SocketTicket> {
  const doFetch = deps.fetch ?? defaultFetch(deps)
  const url = `${origin}/api/auth/ws-ticket`
  const crossOrigin = origin !== window.location.origin

  let response: Response

  try {
    response = await doFetch(url, {
      // Giving up closes the connection the request sat on, so the next try
      // gets a new one instead of the same dead one.
      ...(timeoutMs !== undefined &&
        typeof AbortSignal !== 'undefined' &&
        typeof AbortSignal.timeout === 'function' && { signal: AbortSignal.timeout(timeoutMs) }),
      ...(bearer
        ? {
            headers: {
              Authorization: `Bearer ${bearer}`,
              ...(remote ? await proofHeaders('POST', url, bearer) : {})
            }
          }
        : // Remote browsers without a proof key retain their HttpOnly cookie.
          { credentials: crossOrigin ? ('include' as const) : ('same-origin' as const) }),
      method: 'POST'
    })
  } catch (error) {
    throw new UnreachableError(error instanceof Error ? error.message : String(error))
  }

  const proofError = await readDeviceProofError(response)

  if (proofError) {
    throw proofError
  }

  if (response.status === 401) {
    throw new UnauthorizedError()
  }

  if (!response.ok) {
    throw new UnreachableError(`The daemon refused a WebSocket ticket (HTTP ${response.status}).`)
  }

  const body = (await response.json()) as SocketTicket

  if (!body.ticket) {
    throw new UnreachableError('The daemon returned an empty WebSocket ticket.')
  }

  return body
}

/** The `/api/ws` URL with a single-use ticket from the device credential. */
export async function resolveWsUrl(
  target: ConnectionTarget,
  deps: ConnectionDeps = {},
  timeoutMs?: number,
  routes?: DeviceRoutes,
  retry = false
): Promise<string> {
  const saved = targetOrigin(target)
  const bearer = await bearerToken(target, deps)

  const mint = (address: string) =>
    mintTicket(address, bearer, target.kind === 'remote', deps, timeoutMs)

  const { origin, ticket } =
    routes && target.kind === 'remote' && bearer
      ? await routes.dial(
          saved,
          mint,
          (address, hints) =>
            verifyDaemonIdentity(address, hints, deps.fetch ?? defaultFetch(deps)),
          retry
        )
      : { origin: saved, ...(await mint(saved)) }

  const url = new URL(origin)
  const base = { host: url.host, path: '/api/ws', protocol: url.protocol }

  return buildHermesWebSocketUrl({ ...base, authParam: ['ticket', ticket] })
}

/**
 * Exchange a pairing code for a long-lived device token. Electron routes this
 * through the main process (`window.hexbot.pair`) because the daemon's CORS
 * policy only admits loopback origins.
 */
export async function pairWithDaemon(
  host: string,
  port: number,
  code: string,
  deviceName: string,
  deps: ConnectionDeps = {}
): Promise<{ daemonName: string; deviceId: string; deviceToken: string }> {
  const bridge = (deps.bridge ?? getBridge)()

  if (bridge) {
    const proof = await proofHeaders('POST', `http://${host}:${port}/auth/password-login`)
    const result = unwrapPairingReply(await bridge.pair(host, port, code, deviceName, proof.DPoP))

    return {
      daemonName: result.daemon_name,
      deviceId: result.device_id,
      deviceToken: result.device_token
    }
  }

  const doFetch = deps.fetch ?? defaultFetch(deps)
  const origin = `http://${host}:${port}`
  const crossOrigin = new URL(origin).origin !== window.location.origin
  const proof = crossOrigin ? await proofHeaders('POST', `${origin}/auth/password-login`) : {}
  let response: Response

  try {
    response = await doFetch(`${origin}/auth/password-login`, {
      body: JSON.stringify({
        password: code,
        provider: 'hexbot',
        username: deviceName,
        device_name: deviceName,
        platform: typeof navigator === 'undefined' ? 'web' : navigator.platform
      }),
      headers: {
        'Content-Type': 'application/json',
        ...proof
      },
      method: 'POST',
      credentials: 'include'
    })
  } catch (error) {
    throw new UnreachableError(error instanceof Error ? error.message : String(error))
  }

  const proofError = await readDeviceProofError(response)

  if (proofError) {
    throw proofError
  }

  if (response.status === 400 || response.status === 404) {
    throw new InvalidCodeError()
  }

  if (response.status === 401) {
    throw new InvalidCodeError()
  }

  if (!response.ok) {
    throw new UnreachableError(`Pairing failed (HTTP ${response.status}).`)
  }

  const body = (await response.json()) as {
    daemon_name?: string
    device_id?: string
    device_token?: string
  }

  if (!body.device_token) {
    await verifyBrowserCookie(origin, body.daemon_name ?? host, deps)
  }

  return {
    daemonName: body.daemon_name ?? host,
    deviceId: body.device_id ?? '',
    // Same-origin browsers keep their cookie session. Remote proof clients receive a token.
    deviceToken: body.device_token ?? ''
  }
}

/**
 * Owns one daemon connection: opens it, keeps it open, and publishes state to
 * the `connection` store.
 */
export class ConnectionSupervisor {
  private routes = new DeviceRoutes()
  private rosterDaemon: string | null = null
  private attempt = 0
  private client: HexbotRpcClient | null = null
  private connectedAt = 0
  private detach: (() => void) | null = null
  /** Bumped on every start/stop so a late async open cannot win a race. */
  private generation = 0
  private revoked = false
  private retryTimer: null | ReturnType<typeof setTimeout> = null
  private stopped = true
  private target: ConnectionTarget | null = null
  private starting: Promise<void> | null = null
  /** The handshake in flight, so a second one cannot open another socket. */
  private connecting: Promise<void> | null = null

  constructor(private readonly deps: ConnectionDeps = {}) {}

  get rpc(): HexbotRpcClient | null {
    return this.client
  }

  /** Connect to `target` and keep reconnecting until `stop()`. */
  start(target: ConnectionTarget): Promise<void> {
    // The target-setting action and root lifecycle can observe the same
    // target in one render. Share that handshake instead of cancelling it.
    if (!this.stopped && this.target === target && this.starting) {
      return this.starting
    }

    this.teardown()
    this.stopped = false
    this.revoked = false
    this.attempt = 0
    this.connectedAt = 0
    this.target = target
    this.routes = new DeviceRoutes()
    clearPersonalState()

    this.starting = this.attemptConnect()

    return this.starting
  }

  stop(): void {
    this.teardown()
    connectionActions().setStatus('idle', { attempt: 0, error: null })
  }

  /** Drop the backoff and try again now (the "Retry" button). */
  retryNow(): Promise<void> {
    if (!this.target || this.client) {
      return Promise.resolve()
    }

    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }

    this.stopped = false
    this.attempt = 0

    return this.attemptConnect()
  }

  private teardown(): void {
    invalidateConnectionReads()
    stopRosterWrites()
    suspendCache()
    this.generation += 1
    this.stopped = true
    this.starting = null
    this.connecting = null

    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }

    this.detach?.()
    this.detach = null

    if (this.client) {
      // Leaving this daemon ends what its bots started on this computer.
      connectionClosed()
    }

    this.client?.close()
    this.client = null
    setActiveRpc(null)
    connectionActions().setDaemon(null)
  }

  /**
   * One handshake at a time. Two would each open a socket and route its
   * events, so the chat would get every event twice: Reconnect now during a
   * slow Connect handshake showed a bot's visual twice until a restart.
   */
  private attemptConnect(): Promise<void> {
    if (this.connecting) {
      return this.connecting
    }

    const attempt = this.tryConnect().finally(() => {
      if (this.connecting === attempt) {
        this.connecting = null
      }
    })

    this.connecting = attempt

    return attempt
  }

  private async tryConnect(): Promise<void> {
    if (this.stopped || !this.target) {
      return
    }

    const generation = this.generation
    const target = this.target
    const store = connectionActions()

    store.setStatus(this.connectedAt ? 'reconnecting' : 'connecting', { attempt: this.attempt })

    try {
      await this.open(target, generation)
    } catch (error) {
      if (generation !== this.generation || this.stopped) {
        return
      }

      if (error instanceof DeviceProofError) {
        // A changed key needs pairing; temporary proof failures keep reconnecting.
        if (error.code === 'dpop_key_mismatch') {
          this.handleUnauthorized(error.message, true)
          store.setStatus('unauthorized', { attempt: 0, proofError: error })
        } else {
          this.scheduleRetry(error)
        }

        return
      }

      if (error instanceof UnauthorizedError) {
        this.handleUnauthorized(error.message)

        return
      }

      this.scheduleRetry()
    }
  }

  private async open(target: ConnectionTarget, generation: number): Promise<void> {
    // A request can stall without failing. Give up on it, or the one attempt
    // allowed at a time would hold Reconnect now forever.
    // The ticket is the first thing asked of the daemon: every round trip
    // before the socket is one more wait on a far link.
    const wsUrl = await withDeadline(
      resolveWsUrl(target, this.deps, undefined, this.routes, this.attempt > 0),
      READY_TIMEOUT_MS,
      'The daemon did not answer.'
    )

    if (generation !== this.generation) {
      return
    }

    const client = new HexbotRpcClient(wsUrl, {
      anticipate: FIRST_READS,
      inflate: gunzipSync,
      onSocketClose: event => {
        // 4401/4403 are the gateway's auth close codes; treat them the same
        // as a 401 on the ticket mint.
        if (event.code === 4401 || event.code === 4403) {
          this.revoked = true
        }

        return false
      },
      reopen: attempt => this.reopen(target, generation, attempt),
      resumeWindowMs: onThisComputer(targetOrigin(target))
        ? LOCAL_RESUME_WINDOW_MS
        : RESUME_WINDOW_MS,
      socketFactory: this.deps.socketFactory
    })

    const ready = new Promise<ReadyPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new UnreachableError('The daemon did not send gateway.ready.'))
      }, READY_TIMEOUT_MS)

      const off = client.subscribe<ReadyPayload>('gateway.ready', event => {
        clearTimeout(timer)
        off()
        resolve(event.payload ?? {})
      })
    })

    await client.connect()

    const payload = await ready

    if (generation !== this.generation) {
      client.close()

      return
    }

    this.client = client
    const report = () => this.routes.report(params => client.call('hexbot.devices.routes', params))
    report()
    this.detach = attachEventRouting(client)
    setActiveRpc(client)
    // The handshake is done. A drop while hydrating must start a new one,
    // not join this attempt.
    this.connecting = null

    client.onState(state => {
      if (state === 'closed' || state === 'error') {
        // Only this connection's end stops what bots started here: a late
        // close from an older one must not end work for the current daemon.
        if (generation === this.generation && client === this.client) {
          connectionClosed()
        }

        this.handleDrop(generation)
      }
    })

    client.onLink(link => {
      if (generation !== this.generation || client !== this.client) {
        return
      }

      if (link === 'down') {
        // The daemon let go of this computer with the socket, and failed
        // what bots were running here; the page keeps everything else.
        connectionClosed()
        connectionActions().setLink('down')

        return
      }

      // The same connection on a new socket. Only what the daemon ties to
      // one socket starts again: this computer, this app's report, and
      // links to media (anything that reads `connects`).
      report()
      connectionActions().resumed()
      void offerThisComputer()
      connectionOpened()
    })

    this.adoptEpoch(payload.replay_epoch ?? null)

    this.connectedAt = Date.now()
    this.attempt = 0
    connectionActions().setStatus('connected', { attempt: 0, error: null })

    await this.hydrate()
    // A desktop app on another computer offers it, if the user allowed it there.
    watchThisComputer()
    void offerThisComputer()
    // Every desktop app reports itself for Update everything.
    watchThisApp()
    connectionOpened()
    void useUpdateRun.getState().refresh()
  }

  /**
   * Another ticket for the socket's replacement, or null when this is not a
   * bad link: a stopped supervisor, or a refusal, which the full reconnect
   * shows for what it is.
   */
  private async reopen(
    target: ConnectionTarget,
    generation: number,
    attempt: number
  ): Promise<null | string> {
    if (generation !== this.generation || this.stopped) {
      return null
    }

    const timeoutMs = REOPEN_TIMEOUTS_MS[attempt - 1] ?? 10_000

    try {
      // What killed the socket often killed the idle connections a request
      // would reuse. After a first try that went nowhere, two go out at
      // once: they cannot both be given the same dead connection, and a
      // ticket nobody uses expires by itself.
      return await firstTicket(
        Array.from({ length: attempt === 1 || this.routes.hasAlternatives ? 1 : 2 }, () =>
          resolveWsUrl(target, this.deps, timeoutMs, this.routes, attempt > 1)
        )
      )
    } catch (error) {
      if (error instanceof UnauthorizedError || error instanceof DeviceProofError) {
        return null
      }

      throw error
    }
  }

  /**
   * The network changed, the computer woke, or the app came back to the
   * front: find out now whether the daemon still answers instead of at the
   * next heartbeat, and stop waiting out a backoff.
   */
  nudge(): void {
    if (this.client) {
      this.client.probe()

      return
    }

    if (this.retryTimer && this.target && !this.stopped) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
      void this.attemptConnect()
    }
  }

  /**
   * A new replay epoch means the daemon restarted: live session ids from the
   * previous process are gone, so open sections are reopened lazily.
   */
  private adoptEpoch(epoch: null | string): void {
    const store = connectionActions()

    if (epoch && store.epoch && store.epoch !== epoch) {
      sectionsActions().clearLive()
    }

    store.setEpoch(epoch)
  }

  private async hydrate(): Promise<void> {
    const store = connectionActions()
    const { target, epoch } = store
    const client = this.client
    const generation = this.generation

    const current = () =>
      client === this.client &&
      generation === this.generation &&
      target === connectionActions().target &&
      epoch === connectionActions().epoch

    store.setDaemon(null)

    // Capabilities and install identity do not depend on settings, rooms, or
    // profile hydration. Publish them even if another RPC fails first.
    const info = (client?.call<DaemonInfo>('hexbot.info') ?? Promise.resolve(null)).then(
      async info => {
        if (!current()) {
          return
        }

        const scope = cacheScope(target)

        if (this.rosterDaemon && info?.install_id !== this.rosterDaemon) {
          clearPersonalState()
        }

        this.rosterDaemon = info?.install_id ?? null

        if (await authorizeCache(scope, info?.install_id, current)) {
          if (!current()) {
            return
          }

          await restoreRoster(scope)
        }

        if (!current()) {
          return
        }

        store.setDaemon(info)
        // Subscribe before network refreshes; room-list readiness gates persistence.
        keepRoster(scope)
        const last = uiActions().lastSection

        if (last?.daemon && info?.install_id && last.daemon !== info.install_id) {
          uiActions().setLastSection(null)
        }

        return info
      }
    )

    // The roster loads even when info fails, so the app never waits on it for good.
    const answered = info.catch(() => undefined)

    const roster = answered.then(async () => {
      if (!current()) {
        return
      }

      await Promise.all([
        botsActions().refresh(),
        useRooms.getState().refresh(),
        useMe.getState().refresh(),
        sectionsActions().refresh()
      ])

      // Every bot's chat comes over in the background, so switching shows it at once.
      if (current()) {
        prefetchChats()
      }
    })

    try {
      await Promise.all([
        info,
        roster,
        settingsActions().refresh(),
        useHeartbeat.getState().refreshLoaded()
      ])
    } catch (error) {
      if (current()) {
        store.setStatus('connected', {
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  private handleDrop(generation: number): void {
    if (generation !== this.generation || this.stopped) {
      return
    }

    invalidateConnectionReads()
    stopRosterWrites()
    suspendCache()
    setActiveRpc(null)
    connectionActions().setDaemon(null)
    this.detach?.()
    this.detach = null
    this.client = null

    if (this.revoked) {
      this.handleUnauthorized('This device was revoked by the daemon.')

      return
    }

    // Reset the backoff when the connection held for long enough.
    if (this.connectedAt && Date.now() - this.connectedAt >= STABLE_RESET_MS) {
      this.attempt = 0
    }

    this.scheduleRetry()
  }

  private handleUnauthorized(message: string, preserveTarget = false): void {
    const scope = cacheScope(this.target)
    this.teardown()
    void revokeCache(scope)
    clearPersonalState()

    if (!preserveTarget) {
      connectionActions().clearTarget()
    }

    connectionActions().setStatus('unauthorized', { attempt: 0, error: message })
  }

  private scheduleRetry(proofError: DeviceProofError | null = null): void {
    this.attempt += 1

    const delay = Math.max(
      proofError?.retryAfterMs ?? 0,
      Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (this.attempt - 1))
    )

    connectionActions().setStatus(this.connectedAt ? 'reconnecting' : 'offline', {
      attempt: this.attempt,
      error: null,
      proofError
    })

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.attemptConnect()
    }, delay)
  }
}

let supervisor: ConnectionSupervisor | null = null

export function getSupervisor(): ConnectionSupervisor {
  if (!supervisor) {
    const created = new ConnectionSupervisor()

    supervisor = created

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => created.nudge())
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          created.nudge()
        }
      })
    }
  }

  return supervisor
}

/** Store the target and connect to it. */
export function connectTo(target: ConnectionTarget): Promise<void> {
  connectionActions().setTarget(target)

  return getSupervisor().start(target)
}

export function disconnect(): void {
  getSupervisor().stop()
}

export function unwrapPairingReply<T>(reply: PairingReply<T>): T {
  if (reply.ok) {
    return reply.value
  }

  const { code, serverTime, proofTime, retryAfterMs } = reply.error

  if (isDeviceProofCode(code)) {
    throw new DeviceProofError(code, serverTime, proofTime, retryAfterMs)
  }

  if (code === 'invalid_code') {
    throw new InvalidCodeError()
  }

  throw new UnreachableError()
}

export class BrowserCookieError extends Error {
  constructor(name: string, origin: string) {
    super(
      `This browser can't keep a key or a sign-in cookie for ${name} from this page. Open ${origin} directly to connect to ${name}.`
    )
    this.name = 'BrowserCookieError'
  }
}

/** Check cookie acceptance before persisting a keyless browser target. */
export async function verifyBrowserCookie(
  origin: string,
  name: string,
  deps: ConnectionDeps = {}
): Promise<void> {
  try {
    await mintTicket(origin, '', false, deps)
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw new BrowserCookieError(name, origin)
    }

    throw error
  }
}

/** Never display a fetch or Electron IPC exception verbatim. */
export function pairingErrorMessage(reason: unknown): string {
  if (
    reason instanceof DeviceProofError ||
    reason instanceof BrowserCookieError ||
    reason instanceof DaemonIdentityError ||
    reason instanceof DaemonUnreachableError
  ) {
    return reason.message
  }

  if (reason instanceof InvalidCodeError) {
    return 'The pairing code is invalid or expired.'
  }

  if (reason instanceof UnauthorizedError) {
    return 'This device was revoked. Pair it again.'
  }

  return 'The daemon could not be reached.'
}
