import {
  DeviceProofError,
  DeviceRoutes,
  JsonRpcGatewayClient,
  type GatewayEvent,
  type LinkState
} from '@hermes/shared'
import { gunzipSync } from 'fflate'
import { watchPush } from './push'
import { gatewayAddress, openGateway, RevokedError } from './transport'
import type { SavedDaemon } from './types'
export type MobileConnectionState = 'connecting' | 'connected' | 'offline' | 'revoked'
/**
 * How long each try at a ticket for a replacement socket may take. The first
 * is short: a request that sits on a dead connection never fails by itself.
 */
const REOPEN_TIMEOUTS_MS = [2500, 4000, 8000]
/**
 * One client per selected daemon. Retire it before switching to avoid cross-daemon events.
 *
 * A phone changes network all the time. A socket that drops is replaced
 * underneath the connection: the client gets another ticket, the daemon sends
 * the events since the last one seen, and calls still waiting go out again.
 * The state stays `connected` and nothing is read again; `onLink` says it is
 * happening. Only when that fails for 30 seconds, or the daemon restarted,
 * does the connection go `offline` and reconnect from scratch.
 */
export class MobileSession {
  readonly client = new JsonRpcGatewayClient({
    requestIdPrefix: 'mobile',
    requestTimeoutMs: 30000,
    inflate: gunzipSync,
    reopen: attempt => this.reopen(attempt)
  })
  private routes = new DeviceRoutes()
  updateRoutes(daemon: SavedDaemon) {
    this.daemon = daemon
    this.routes = new DeviceRoutes()
  }
  private reportRoutes() {
    this.routes.report(params => this.client.request('hexbot.devices.routes', params))
  }
  private stopped = false
  private suspended = false
  private connecting = false
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private connectedAt = 0
  private stopPush?: () => void
  constructor(
    public daemon: SavedDaemon,
    private token: string,
    private onState: (state: MobileConnectionState, error?: Error) => void,
    private onReady: () => Promise<void>,
    onEvent: (event: GatewayEvent) => void,
    private onLink?: (link: LinkState) => void
  ) {
    this.client.onEvent(onEvent)
    this.client.onLink(link => {
      if (link === 'up') {
        this.reportRoutes()
        this.startPush()
      } else this.stopPush?.()
      if (!this.stopped && !this.suspended) onLink?.(link)
    })
    this.client.onState(state => {
      if (state === 'closed' || state === 'error') this.stopPush?.()
      if (!this.stopped && !this.connecting && (state === 'closed' || state === 'error'))
        this.schedule()
    })
  }
  private startPush(): void {
    if (this.stopped || this.suspended) return
    this.stopPush?.()
    this.stopPush = watchPush(
      (method, params) => this.client.request(method, params),
      this.daemon.deviceId
    )
  }
  async connect(): Promise<void> {
    this.suspended = false
    if (this.stopped || this.connecting) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.client.connectionState === 'open') {
      // A short absence replays from the last event. Reopening every chat
      // here would clear the visible reply and race the replay.
      if (this.client.linkState === 'down') this.onLink?.('down')
      this.client.probe()
      if (this.client.connectionState === 'open') return
      // The resume window expired while JS was asleep.
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
    }
    this.connecting = true
    this.onState('connecting')
    try {
      await openGateway(this.client, this.daemon, this.token, this.routes, this.failures > 0)
      if (this.stopped || this.suspended) {
        this.client.close()
        return
      }
      this.reportRoutes()
      this.connectedAt = Date.now()
      this.startPush()
      await this.onReady()
      if (!this.stopped && !this.suspended) this.onState('connected')
    } catch (error) {
      this.client.close()
      if (this.stopped) return
      const failure = error instanceof Error ? error : new Error(String(error))
      if (error instanceof RevokedError) {
        this.onState('revoked', failure)
        this.stop()
        return
      }
      this.onState('offline', failure)
      this.schedule()
    } finally {
      this.connecting = false
    }
  }
  /** The phone moved to another network, which can leave the old socket open but dead. */
  networkChanged(): void {
    if (!this.suspended && !this.stopped) void this.connect()
  }
  /**
   * Another ticket for the socket's replacement, or null when this is not a
   * bad link: the session ended, or the daemon refused, which the full
   * reconnect shows for what it is.
   */
  private async reopen(attempt: number): Promise<null | string> {
    if (this.stopped || this.suspended) return null
    try {
      return await gatewayAddress(
        this.daemon,
        this.token,
        REOPEN_TIMEOUTS_MS[attempt - 1] ?? 10000,
        this.routes,
        attempt > 1
      )
    } catch (error) {
      if (error instanceof RevokedError || error instanceof DeviceProofError) return null
      throw error
    }
  }
  private schedule(): void {
    if (this.stopped || this.suspended || this.timer) return
    if (this.connectedAt && Date.now() - this.connectedAt > 30000) this.failures = 0
    this.onState('offline')
    const delay = Math.min(16000, 1000 * 2 ** this.failures++)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.connect()
    }, delay)
  }
  suspend(): void {
    this.suspended = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    // Only a connection which finished its initial sync can resume without it.
    if (this.connecting) this.client.close()
    else this.client.suspend()
  }
  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.client.close()
  }
}
