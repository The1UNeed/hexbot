import {
  type ConnectionState,
  type GatewayClientOptions,
  type GatewayEvent,
  type GatewayEventName,
  JsonRpcGatewayClient,
  type LinkState,
  type RequestOptions
} from '@hermes/shared'

export class HexbotRpcClient {
  private readonly client: JsonRpcGatewayClient

  constructor(
    private readonly wsUrl: string,
    options: GatewayClientOptions = {}
  ) {
    this.client = new JsonRpcGatewayClient(options)
  }

  get connectionState(): ConnectionState {
    return this.client.connectionState
  }

  get url(): string {
    return this.wsUrl
  }

  connect(): Promise<void> {
    return this.client.connect(this.wsUrl)
  }

  /** `down` while this connection waits for a new socket; calls made then wait with it. */
  get linkState(): LinkState {
    return this.client.linkState
  }

  /** Which socket the connection is on; it moves on when a dropped one is replaced. */
  get socketId(): number {
    return this.client.socketId
  }

  call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
    options?: RequestOptions
  ): Promise<T> {
    if (options) {
      return this.client.request<T>(method, params, timeoutMs, undefined, options)
    }

    return timeoutMs === undefined
      ? this.client.request<T>(method, params)
      : this.client.request<T>(method, params, timeoutMs)
  }

  /** Hears the socket under this connection go and come back. */
  onLink(handler: (link: LinkState) => void): () => void {
    return this.client.onLink(handler)
  }

  /** Check the link now: the network changed, or the app came back to the front. */
  probe(): void {
    this.client.probe()
  }

  subscribe<P = unknown>(
    type: GatewayEventName,
    handler: (event: GatewayEvent<P>) => void
  ): () => void {
    return this.client.on(type, handler)
  }

  onEvent(handler: (event: GatewayEvent) => void): () => void {
    return this.client.onEvent(handler)
  }

  onState(handler: (state: ConnectionState) => void): () => void {
    return this.client.onState(handler)
  }

  close(): void {
    this.client.close()
  }
}

let active: HexbotRpcClient | null = null

/**
 * The connection supervisor publishes the live client here; `lib/api.ts` and
 * the stores read it so they never need a React context or a prop drill.
 */
export class NotConnectedError extends Error {
  constructor(method: string) {
    super(`not connected to a Hexbot daemon (while calling ${method})`)
    this.name = 'NotConnectedError'
  }
}

/** The connection calls go to now, or null between connections. */
export function activeRpc(): HexbotRpcClient | null {
  return active
}

const waiters: Array<(client: HexbotRpcClient) => void> = []

export function setActiveRpc(client: HexbotRpcClient | null): void {
  active = client

  if (client) {
    for (const resolve of waiters.splice(0)) {
      resolve(client)
    }
  }
}

/**
 * Notes the connection calls go to now. The function it returns says
 * whether they still go there: a confirmation the user gave while it was
 * open is for that daemon, never one switched to since.
 */
export function sameConnection(): () => boolean {
  const at = active

  // With none, the call fails as it would have; a daemon that connected
  // meanwhile is not the one the user was asked about.
  return () => active === at
}

/** Said when the daemon changed while a confirmation was open. */
export const DAEMON_CHANGED = 'The daemon changed while this was open. Nothing was changed.'

/** How long a call waits for a connection before failing. */
export const CONNECT_WAIT_MS = 15_000

function waitForActive(timeoutMs: number): Promise<HexbotRpcClient> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = waiters.indexOf(onReady)

      if (index >= 0) {
        waiters.splice(index, 1)
      }

      reject(new NotConnectedError('(timed out waiting for a connection)'))
    }, timeoutMs)

    function onReady(client: HexbotRpcClient): void {
      clearTimeout(timer)
      resolve(client)
    }

    waiters.push(onReady)
  })
}

/**
 * Call a method on the active connection, waiting up to `waitMs` for one.
 * With 0 it never waits: a call that carries a secret goes out on the
 * connection there is now or not at all, never to a daemon switched to since.
 * `timeoutMs` is for a call that takes longer than most.
 */
export async function rpcCall<T>(
  method: string,
  params: Record<string, unknown> = {},
  waitMs = CONNECT_WAIT_MS,
  timeoutMs?: number,
  options?: RequestOptions
): Promise<T> {
  const client = active ?? (waitMs > 0 ? await waitForActive(waitMs).catch(() => null) : null)

  if (!client) {
    throw new NotConnectedError(method)
  }

  if (options) {
    return client.call<T>(method, params, timeoutMs, options)
  }

  return timeoutMs === undefined
    ? client.call<T>(method, params)
    : client.call<T>(method, params, timeoutMs)
}
