export type GatewayEventName =
  | 'gateway.ready'
  | 'session.info'
  | 'session.usage'
  | 'message.start'
  | 'message.delta'
  | 'message.interim'
  | 'message.complete'
  | 'thinking.delta'
  | 'reasoning.delta'
  | 'reasoning.available'
  | 'status.update'
  | 'tool.start'
  | 'tool.progress'
  | 'tool.complete'
  | 'tool.generating'
  | 'todo.updated'
  | 'clarify.request'
  | 'clarify.resolved'
  | 'clarify.expire'
  | 'approval.request'
  | 'approval.resolved'
  | 'approval.expire'
  | 'sudo.request'
  | 'secret.request'
  | 'background.complete'
  | 'error'
  | 'skin.changed'
  | (string & {})

export interface GatewayEvent<P = unknown> {
  payload?: P
  /** Renderer-side source tag added by the Desktop gateway registry. */
  profile?: string
  /** Registry connection whose socket delivered the event (renderer-side tag;
   * absent for the local/legacy primary path). */
  connectionId?: string
  session_id?: string
  type: GatewayEventName
}

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'closed' | 'error'
export type GatewayRequestId = number | string

export interface JsonRpcErrorPayload {
  code?: number
  data?: unknown
  message?: string
}

export interface JsonRpcFrame {
  error?: JsonRpcErrorPayload
  id?: GatewayRequestId | null
  method?: string
  params?: GatewayEvent
  result?: unknown
}

/** JSON-RPC error with optional structured `data` from the gateway. */
export class JsonRpcGatewayError extends Error {
  readonly code?: number
  readonly data?: unknown

  constructor(message: string, options?: { code?: number; data?: unknown }) {
    super(message)
    this.name = 'JsonRpcGatewayError'
    this.code = options?.code
    this.data = options?.data
  }
}

export type WebSocketLike = WebSocket

/**
 * Whether the socket under an open connection is there. A client that can
 * reopen it keeps `connectionState` at `open` while the link is `down`: calls
 * wait, and events continue where they stopped once it is `up` again.
 */
export type LinkState = 'up' | 'down'

export interface RequestOptions {
  /**
   * The answer may arrive behind everything else. For reads nobody is
   * waiting on, such as a chat read ahead of time, so they never hold back a
   * reply or an event on a slow link.
   */
  background?: boolean
}

type PendingCall = {
  /** The request as sent, to send again on the next socket. */
  frame: string
  reject: (error: Error) => void
  resolve: (value: unknown) => void
  /**
   * Starts the default timeout again. That time is for the daemon to answer
   * over a working link, so it stops while the link is down and starts over
   * when the call goes out on the next socket. A call's own timeout runs on.
   */
  restart?: () => void
  timer?: ReturnType<typeof setTimeout>
}

interface Resume {
  /** An address already in hand for the first attempt. */
  address?: string
  attempt: number
  deadline: number
  /** Why the socket went, for callers if it never comes back. */
  error: Error
  /** Set when trying again cannot help: another daemon process, or a refusal. */
  fatal: boolean
  /** In the background the phone waits for a foreground probe before redialling. */
  paused?: boolean
  /** Only the first new send during a drop gets a fresh window. */
  extendedForSend?: boolean
  run: number
  /** Settles the attempt waiting for the new socket's `gateway.ready`. */
  settle?: (error?: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export interface GatewayClientOptions {
  closedErrorMessage?: string
  connectErrorMessage?: string
  connectTimeoutMs?: number
  createRequestId?: (nextId: number) => GatewayRequestId
  /**
   * Whether the daemon may compress large answers. Defaults to yes when
   * `inflate` is given and the daemon is on another computer.
   */
  compress?: boolean
  heartbeatDeadlineMs?: number
  heartbeatIntervalMs?: number
  /**
   * Reads the app is about to make, sent the moment the socket opens instead
   * of one after another as each answer arrives. The app's own call for the
   * same method and params then takes that answer, once, if no event came in
   * after it; otherwise it asks as usual. On a far link this saves a round
   * trip for every step it covers. Only for reads without side effects.
   */
  anticipate?: readonly { method: string; params?: Record<string, unknown> }[]
  /** Unpacks gzip. Without it the daemon is never asked to compress. */
  inflate?: (bytes: Uint8Array) => Uint8Array
  /** Return true to intercept the default closed-state transition. */
  onSocketClose?: (event: CloseEvent) => boolean | void
  /**
   * A fresh address for the same daemon, or null to give up. With it, a
   * socket that drops is replaced underneath the connection: unanswered
   * calls are sent again and events continue from the last one seen. Only
   * when that fails for `resumeWindowMs`, or the daemon is another process,
   * does the connection report `closed`. `attempt` counts from 1, so the
   * owner can give the first tries less time: what killed the socket often
   * killed the connections its requests would reuse.
   */
  reopen?: (attempt: number) => Promise<null | string>
  requestIdPrefix?: string
  requestTimeoutMs?: number
  /** How long to retry a dropped socket. The first new send can restart this window once. */
  resumeWindowMs?: number
  socketFactory?: (url: string) => WebSocketLike
  notConnectedErrorMessage?: string
}

const ANY = '*'
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
// Replay fetch after reconnect: bounded so a wedged backend can't hold the
// guard open; generous enough for a 512-frame ring to drain.
const REPLAY_REQUEST_TIMEOUT_MS = 10_000
// A daemon that sends large answers in pieces is heard from every few
// seconds on any link that works, so a silent socket is a dead one. An older
// daemon sends each answer whole, and a large one on a slow link is silence
// for as long as it takes: it keeps the longer deadline.
const DEFAULT_HEARTBEAT_INTERVAL_MS = 4_000
const DEFAULT_HEARTBEAT_DEADLINE_MS = 10_000
const LEGACY_HEARTBEAT_INTERVAL_MS = 15_000
const LEGACY_HEARTBEAT_DEADLINE_MS = 45_000
const DEFAULT_RESUME_WINDOW_MS = 30_000
/** A call on a socket that heard nothing for this long also asks whether it still works. */
const QUIET_MS = 1_000
/** A socket this long without an answer is suspect: ask the daemon another way. */
const SUSPECT_MS = 1_000
/**
 * One lost packet holds up a live socket for about a second and some round
 * trips, so a far one gets longer before a fresh connection takes its place.
 */
const SILENT_MAX_MS = 2_500
/** An upload this large can hold a ping back on a slow link that works. */
const UPLOAD_FRAME = 16 * 1024
/** A timer this late means the app was busy or asleep, and answers may still wait to be read. */
const LATE_MS = 200
/** One try at a new socket: its address, the handshake, and `gateway.ready`. */
const RESUME_ATTEMPT_MS = 10_000
/** The wait before each further try. Short: a try that fails costs one small request. */
const RESUME_BACKOFF_MS = [0, 300, 1_000, 2_000]
/** Close codes that say a new socket to the same address is not the answer. */
const NO_RESUME = new Set([1012, 4401, 4403])
// Binary messages carry one piece of a large frame (`server_link.rs`).
const PIECE = 1
const PIECE_LAST = 1
const PIECE_GZIP = 2
const PIECE_BACKGROUND = 4
/** Tell the daemon how much of its background answers arrived this often. */
const RECEIVED_EVERY = 64 * 1024
/** An answer asked for ahead of time is offered to the app for this long. */
const ANTICIPATED_FOR_MS = 30_000
// Read reports (`gateway.ready` with `flow`): the daemon keeps about half a
// second in flight from the rate this client reads at, and merges streamed
// text while the rest waits. It learns that rate from these reports: at once
// after this much, otherwise soon after the last message.
const ACK_BYTES = 8 * 1024
// Several small token batches can share one report. Large reads still
// acknowledge immediately, before the smallest send window fills.
const ACK_DELAY_MS = 100

/** One call, however its params were written. */
function signature(method: string, params: Record<string, unknown>): string {
  const ordered = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(ordered)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, item]) => [key, ordered(item)])
          )
        : value

  return `${method}\n${JSON.stringify(ordered(params))}`
}

class ResumeRefused extends Error {}

/** A message's size on the wire, near enough for read reports. */
function messageSize(data: unknown): number {
  if (typeof data === 'string') {
    return data.length
  }

  if (data instanceof ArrayBuffer) {
    return data.byteLength
  }

  if (ArrayBuffer.isView(data)) {
    return data.byteLength
  }

  return 0
}

function randomKey(): string {
  const bytes = new Uint8Array(9)

  const source = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => unknown } })
    .crypto

  if (source?.getRandomValues) {
    source.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }

  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    /^127(\.\d{1,3}){3}$/.test(hostname)
  )
}

/** UTF-8 to text, for runtimes without TextDecoder. */
function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder().decode(bytes)
  }

  let text = ''
  let i = 0

  while (i < bytes.length) {
    const lead = bytes[i++] ?? 0
    let point = lead

    if (lead >= 0xf0) {
      point = ((lead & 0x07) << 18) | ((bytes[i++]! & 0x3f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f)
    } else if (lead >= 0xe0) {
      point = ((lead & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f)
    } else if (lead >= 0xc0) {
      point = ((lead & 0x1f) << 6) | (bytes[i++]! & 0x3f)
    }

    text += String.fromCodePoint(point)
  }

  return text
}

// A reconnect after sleep/wake must not hang forever in 'connecting' (which
// keeps the composer disabled and stuck on "Starting Hexbot..."). If the open
// handshake doesn't land in this window, fail to 'error' so callers can retry.
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

export class JsonRpcGatewayClient {
  private nextId = 0
  private pending = new Map<GatewayRequestId, PendingCall>()
  private socket: WebSocketLike | null = null
  private socketOrigin?: string
  private state: ConnectionState = 'idle'
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatSequence = 0
  private lastInboundAt = 0
  /** Data messages this socket received, for `gateway.ack`. */
  private received = 0
  private receivedSinceAck = 0
  private ackTimer: ReturnType<typeof setTimeout> | null = null
  /** The daemon reads `gateway.ack` on this socket. */
  private flow = false
  /** Bytes still leaving at the last heartbeat: an upload moving is a link working. */
  private lastBuffered = 0
  /**
   * When the oldest ping still without anything after it went out. A socket
   * is dead when that is too long ago, not when the clock says it was quiet:
   * a hidden tab runs its timers once a minute, and a computer that slept
   * ran none, and neither says anything about the socket.
   */
  private awaitingSince: null | number = null
  /** The latest ping's round trip on this socket, and that ping while it is unanswered. */
  private roundTrip: null | number = null
  private lastPing: null | { at: number; id: string } = null
  /** Whether the check that is running still hears nothing, so a burst of calls checks once. */
  private checking: (() => boolean) | null = null
  /** Tells this client's requests apart from any other's, so one sent twice runs once. */
  private readonly nonce = randomKey()
  /** The daemon said it resumes: keys, pieces, and events from a position. */
  private resumable = false
  /** The newest event seen from this daemon process, whichever session it was for. */
  private lastSeq = 0
  private link: LinkState = 'up'
  private resume: null | Resume = null
  private resumeRuns = 0
  /** Counts sockets; an answer owed to one socket never goes out on the next. */
  private sockets = 0
  private readonly linkHandlers = new Set<(link: LinkState) => void>()
  /** Pieces of large frames still arriving, by stream. */
  private readonly pieces = new Map<number, Uint8Array[]>()
  private compressionFailed = false
  /** The full fields of a streamed message, valid on this socket only. */
  private deltaBase?: GatewayEvent<Record<string, unknown>>
  private backgroundReceived = 0
  private backgroundReported = 0
  /** Answers asked for when the socket opened, each for the app's first matching call. */
  private readonly anticipated = new Map<string, { asked: number; answer: Promise<unknown> }>()
  /** Last observed event seq per session_id — drives lossless reconnect replay. */
  private lastSeenSeq = new Map<string, number>()
  /** Set while a post-reconnect replay fetch is in flight (dedup guard). */
  private replayInFlight = false
  /**
   * While a replay fetch is in flight, live seq'd frames for the sessions
   * being replayed are parked here instead of dispatching immediately.
   * Without this hold, a live frame racing the replay response is dispatched
   * twice (once live, once when the replay returns the same seq) or, worse,
   * advances the watermark so the gap events the replay carries get skipped.
   */
  private replayHold: Map<string, GatewayEvent[]> | null = null
  /**
   * Server process identity for the replay contract (from gateway.ready /
   * session.events.since). Seq counters are in-process on the backend, so a
   * restart resets them while we still hold high watermarks — without this
   * check events_since(sid, 97) returns [] + truncated=false forever and we
   * silently believe nothing was missed.
   */
  private replayEpoch: string | null = null
  private readonly eventHandlers = new Map<string, Set<(event: GatewayEvent) => void>>()
  private readonly stateHandlers = new Set<(state: ConnectionState) => void>()
  private readonly options: Required<
    Omit<
      GatewayClientOptions,
      | 'anticipate'
      | 'compress'
      | 'heartbeatDeadlineMs'
      | 'heartbeatIntervalMs'
      | 'inflate'
      | 'reopen'
      | 'socketFactory'
    >
  > &
    Pick<
      GatewayClientOptions,
      | 'anticipate'
      | 'compress'
      | 'heartbeatDeadlineMs'
      | 'heartbeatIntervalMs'
      | 'inflate'
      | 'reopen'
      | 'socketFactory'
    >

  constructor(options: GatewayClientOptions = {}) {
    this.options = {
      anticipate: options.anticipate,
      closedErrorMessage: options.closedErrorMessage ?? 'WebSocket closed',
      compress: options.compress,
      connectErrorMessage: options.connectErrorMessage ?? 'WebSocket connection failed',
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      createRequestId: options.createRequestId ?? ((nextId: number) => `${options.requestIdPrefix ?? 'r'}${nextId}`),
      heartbeatDeadlineMs: options.heartbeatDeadlineMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      inflate: options.inflate,
      notConnectedErrorMessage: options.notConnectedErrorMessage ?? 'gateway not connected',
      onSocketClose: options.onSocketClose ?? (() => false),
      reopen: options.reopen,
      requestIdPrefix: options.requestIdPrefix ?? 'r',
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      resumeWindowMs: options.resumeWindowMs ?? DEFAULT_RESUME_WINDOW_MS,
      socketFactory: options.socketFactory
    }
  }

  /** `down` while an open connection waits for a new socket. */
  get linkState(): LinkState {
    return this.link
  }

  /** Media and screen links belong to the last socket that successfully connected. */
  get httpOrigin(): string | undefined {
    return this.state === 'open' ? this.socketOrigin : undefined
  }

  /** Which socket this connection is on now: it moves on each time one is replaced. */
  get socketId(): number {
    return this.sockets
  }

  /** Hears the link go down and come back; never called for the first connect. */
  onLink(handler: (link: LinkState) => void): () => void {
    this.linkHandlers.add(handler)

    return () => this.linkHandlers.delete(handler)
  }

  get connectionState(): ConnectionState {
    return this.state
  }

  async connect(wsUrl: string): Promise<void> {
    // Refuse garbage; WebSocket coerces non-strings into
    // `ws://<origin>/[object%20Object]` (#68250 stale-emit boot loop).
    const invalidUrl = () => {
      const got = typeof wsUrl === 'string' ? JSON.stringify(wsUrl) : `type "${typeof wsUrl}"`

      return new Error(`gateway connect() requires a ws:// or wss:// URL string, got ${got}`)
    }

    if (typeof wsUrl !== 'string') {
      throw invalidUrl()
    }

    let url: URL

    try {
      url = new URL(wsUrl)
    } catch {
      throw invalidUrl()
    }

    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw invalidUrl()
    }

    if (this.socket?.readyState === WebSocket.OPEN || this.state === 'connecting' || this.resume) {
      return
    }

    this.setState('connecting')
    this.resumable = false

    await this.openSocket(wsUrl, false)
  }

  /**
   * What this client understands, said in the socket's address so the daemon
   * knows before its first frame. An older daemon ignores all of it.
   */
  private address(wsUrl: string, resuming: boolean): string {
    const url = new URL(wsUrl)

    url.searchParams.set('v', '2')
    url.searchParams.set('delta', '1')

    if (!this.compressionFailed && this.options.inflate && (this.options.compress ?? !isLoopback(url.hostname))) {
      url.searchParams.set('gz', '1')
    }

    if (resuming && this.replayEpoch) {
      url.searchParams.set('resume', `${this.replayEpoch}.${this.lastSeq}`)
    }

    return url.href
  }

  /**
   * Opens a socket and makes it this connection's. A first connect resolves
   * when it opens; a resume resolves only once the daemon confirms that
   * events continue from where the last socket stopped.
   */
  private async openSocket(wsUrl: string, resuming: boolean): Promise<void> {
    const address = this.address(wsUrl, resuming)
    const socket = this.options.socketFactory?.(address) ?? new WebSocket(address)

    try {
      socket.binaryType = 'arraybuffer'
    } catch {
      // A runtime without binary frames never asked for pieces it cannot read.
    }

    this.socket = socket
    this.sockets += 1
    this.stopHeartbeat()
    this.pieces.clear()
    this.deltaBase = undefined
    this.backgroundReceived = 0
    this.backgroundReported = 0
    this.received = 0
    this.receivedSinceAck = 0
    this.flow = false
    this.roundTrip = null
    this.lastPing = null
    this.clearAckTimer()

    socket.addEventListener('message', message => {
      if (this.socket !== socket) {
        return
      }

      this.lastInboundAt = Date.now()
      this.awaitingSince = null
      this.received += 1
      this.receivedSinceAck += messageSize(message.data)
      this.handleMessage(message.data)
      this.acknowledge(socket)
    })

    socket.addEventListener('close', event => {
      if (this.socket !== socket) {
        return
      }

      if (this.options.onSocketClose(event)) {
        return
      }

      this.socketLost(socket, new Error(this.options.closedErrorMessage), event.code)
    })

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
        }

        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
      }

      const fail = (error = new Error(this.options.connectErrorMessage)) => {
        settled = true
        cleanup()

        if (resuming) {
          if (this.resume) {
            this.resume.settle = undefined
          }

          if (this.socket === socket) {
            this.socket = null

            try {
              socket.close()
            } catch {
              // ignore
            }
          }
        }

        reject(error)
      }

      const opened = () => {
        settled = true
        cleanup()
        const url = new URL(wsUrl)
        this.socketOrigin = (url.protocol === 'wss:' ? 'https://' : 'http://') + url.host

        if (!resuming) {
          this.setState('open')
          this.askAhead()
        }

        resolve()
      }

      const onOpen = () => {
        if (settled || this.socket !== socket) {
          return
        }

        if (resuming) {
          // Open is not enough: wait for the daemon to say events continue.
          socket.removeEventListener('open', onOpen)

          return
        }

        opened()
        // Events missed while disconnected are fetched once `gateway.ready`
        // says where this socket's live events begin.
      }

      const onError = () => {
        if (settled || this.socket !== socket) {
          return
        }

        if (resuming) {
          fail()

          return
        }

        settled = true
        cleanup()
        this.setState('error')
        reject(new Error(this.options.connectErrorMessage))
      }

      if (resuming && this.resume) {
        this.resume.settle = error => {
          if (settled) {
            return
          }

          if (error) {
            fail(error)

            return
          }

          opened()
        }
      }

      socket.addEventListener('open', onOpen, { once: true })
      socket.addEventListener('error', onError, { once: true })

      const timeout = resuming ? this.resumeAttemptMs() : this.options.connectTimeoutMs

      if (timeout > 0) {
        timer = setTimeout(() => {
          if (settled) {
            return
          }

          if (resuming) {
            fail()

            return
          }

          settled = true
          cleanup()

          // Drop the half-open socket so the next connect() starts clean
          // instead of short-circuiting on a zombie 'connecting' state.
          if (this.socket === socket) {
            try {
              socket.close()
            } catch {
              // ignore
            }

            this.socket = null
            this.setState('error')
          }

          reject(new Error(this.options.connectErrorMessage))
        }, timeout)
      }
    })
  }

  close(): void {
    const socket = this.socket
    const resuming = this.resume

    if (!socket && !resuming) {
      return
    }

    // Invalidate first. Some native implementations dispatch close synchronously.
    this.socket = null
    this.endResume()

    try {
      socket?.close()
    } finally {
      this.stopHeartbeat()
      this.clearAckTimer()
      this.setState('closed')
      this.rejectAllPending(new Error(this.options.closedErrorMessage))
    }
  }

  /** Close the radio link while the phone sleeps, keeping unanswered calls
   * only for the normal resume window. A deliberate close still forgets them. */
  suspend(): void {
    if (this.resume?.paused) {
      return
    }

    if (this.resume) {
      const { deadline, error, extendedForSend, fatal } = this.resume

      if (fatal) {
        this.close()

        return
      }

      // Retire an in-flight ticket or handshake. It must never reopen in the background.
      this.endResume()
      this.startResume(error, deadline, true, extendedForSend)
    }

    if (this.socket) {
      this.socketLost(this.socket, new Error(this.options.closedErrorMessage), undefined, true)
    }
  }

  /**
   * Find out now whether the link still works, instead of at the next
   * heartbeat: when the network changes, the computer wakes, or the app comes
   * back to the front. A socket that does not answer in `deadlineMs` is
   * replaced, and sooner when `check` finds that only the socket is dead; a
   * resume waiting to try again tries at once.
   */
  probe(deadlineMs = 4_000): void {
    const resume = this.resume

    if (resume) {
      if (Date.now() >= resume.deadline) {
        this.close()
      } else if (resume.timer !== undefined) {
        clearTimeout(resume.timer)
        resume.timer = undefined
        resume.paused = false
        void this.attemptResume(resume.run)
      }

      return
    }

    const socket = this.socket

    // Against a daemon that cannot resume, a wrong guess costs a whole
    // reconnect: there the heartbeat decides, as it always did.
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      this.state !== 'open' ||
      !this.resumable ||
      !this.options.reopen
    ) {
      return
    }

    const silent = this.ask(socket)

    if (!silent) {
      this.socketLost(socket, new Error('WebSocket heartbeat could not be sent'))

      return
    }

    setTimeout(() => {
      if (silent()) {
        this.socketLost(socket, new Error('WebSocket did not answer'))
      }
    }, deadlineMs)
  }

  /** Pings and watches for any sign of life; null when the ping could not go out. */
  private ask(socket: WebSocketLike): (() => boolean) | null {
    const silent = this.silence(socket)

    if (!this.ping(socket)) {
      return null
    }

    if (this.resumable && !this.uploading()) {
      void this.check(socket, silent)
    }

    return silent
  }

  /** Whether, since this call, the socket is still ours and gave no sign of life. */
  private silence(socket: WebSocketLike): () => boolean {
    const received = this.received
    const waiting = () => (typeof socket.bufferedAmount === 'number' ? socket.bufferedAmount : 0)
    const buffered = waiting()

    // A ping can wait behind an upload that is still leaving: the link
    // works, and the heartbeat goes on judging it.
    return () => this.socket === socket && this.received === received && waiting() >= buffered
  }

  /**
   * Replaces a socket that died without a word, soon after its ping instead
   * of at the heartbeat's deadline. Time alone cannot tell a dead socket from
   * a slow link or a busy daemon, so the daemon is asked for a new address
   * over a fresh connection: when that is answered while the socket stays
   * silent, the socket is what is broken, and the address opens the next one.
   */
  private async check(socket: WebSocketLike, silent: () => boolean): Promise<void> {
    const { reopen } = this.options

    // A check that heard its answer says nothing about the socket since.
    if (!reopen || this.checking?.()) {
      return
    }

    const wait = async (ms: number) => {
      let late: boolean

      do {
        const due = Date.now() + ms

        await new Promise(resolve => setTimeout(resolve, ms))
        late = Date.now() - due > LATE_MS
      } while (late && silent())
    }

    this.checking = silent

    try {
      const asked = Date.now()

      const patience = Math.min(
        SILENT_MAX_MS,
        this.roundTrip === null ? SILENT_MAX_MS : SUSPECT_MS + 5 * this.roundTrip
      )

      await wait(SUSPECT_MS)

      // What killed the socket often killed the connections a request would
      // reuse, so this asks as a second attempt does.
      for (let attempt = 2; silent(); attempt++) {
        const address = await reopen(attempt).catch(() => undefined)

        if (address === null) {
          return
        }

        if (address) {
          await wait(Math.max(0, patience - (Date.now() - asked)))

          if (silent()) {
            this.socketLost(socket, new Error('WebSocket did not answer'), undefined, false, address)
          }

          return
        }

        await wait(SUSPECT_MS)
      }
    } finally {
      if (this.checking === silent) {
        this.checking = null
      }
    }
  }

  private uploading(): boolean {
    for (const call of this.pending.values()) {
      if (call.frame.length >= UPLOAD_FRAME) {
        return true
      }
    }

    return false
  }

  /**
   * Invalidate the current socket generation after an ambiguous transport
   * outcome. The outer connection owner decides whether/when to reconnect.
   */
  invalidate(message = this.options.closedErrorMessage): void {
    const socket = this.socket

    if (!socket) {
      return
    }

    this.socketLost(socket, new Error(message))
  }

  on<P = unknown>(type: GatewayEventName, handler: (event: GatewayEvent<P>) => void): () => void {
    let handlers = this.eventHandlers.get(type)

    if (!handlers) {
      handlers = new Set()
      this.eventHandlers.set(type, handlers)
    }

    handlers.add(handler as (event: GatewayEvent) => void)

    return () => handlers?.delete(handler as (event: GatewayEvent) => void)
  }

  onAny(handler: (event: GatewayEvent) => void): () => void {
    return this.on(ANY as GatewayEventName, handler)
  }

  onEvent(handler: (event: GatewayEvent) => void): () => void {
    return this.onAny(handler)
  }

  /** The daemon process this connection talks to (`replay_epoch`); a restart gives a new one. */
  get epoch(): string | null {
    return this.replayEpoch
  }

  onState(handler: (state: ConnectionState) => void): () => void {
    this.stateHandlers.add(handler)
    handler(this.state)

    return () => this.stateHandlers.delete(handler)
  }

  request<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeout?: number,
    signal?: AbortSignal,
    options: RequestOptions = {}
  ): Promise<T> {
    const timeoutMs = timeout ?? this.options.requestTimeoutMs
    const socket = this.socket

    // Native sockets can enter CLOSING before their close event reaches JS.
    if (socket && socket.readyState !== WebSocket.OPEN && this.state === 'open' && !this.resume) {
      this.socketLost(socket, new Error(this.options.closedErrorMessage))
    }

    // While the link is down the call waits for the next socket.
    const waiting = this.resume !== null && this.state === 'open'

    if (!waiting && (!socket || socket.readyState !== WebSocket.OPEN)) {
      return Promise.reject(new Error(this.options.notConnectedErrorMessage))
    }

    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'))
    }

    if (this.anticipated.size && !signal && !options.background && timeoutMs === this.options.requestTimeoutMs) {
      const key = signature(method, params)
      const early = this.anticipated.get(key)

      if (early) {
        // Once: the next call for the same thing is a deliberate fresh read.
        this.anticipated.delete(key)

        if (Date.now() - early.asked < ANTICIPATED_FOR_MS) {
          return early.answer.catch(() => this.request<T>(method, params)) as Promise<T>
        }
      }
    }

    const id = this.options.createRequestId(++this.nextId)

    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined

      const detach = () => {
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort)
        }
      }

      // The key names this call across sockets: sent again after a drop, the
      // daemon answers what it answered the first time instead of running it twice.
      const frame = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
        key: `${this.nonce}:${id}`,
        ...(options.background && { background: true })
      })

      const pending: PendingCall = {
        frame,
        resolve: value => {
          detach()
          resolve(value as T)
        },
        reject: error => {
          detach()
          reject(error)
        }
      }

      if (timeoutMs > 0) {
        const start = () => {
          pending.timer = setTimeout(() => {
            if (this.pending.delete(id)) {
              detach()
              // Include the configured timeout so a caller (or a user looking
              // at an error toast) can tell whether the default 30s window
              // fired or a per-call override — e.g. /compress opts into 120s.
              const seconds = Math.round(timeoutMs / 1000)
              reject(new Error(`request timed out after ${seconds}s: ${method}`))
            }
          }, timeoutMs)
        }

        if (timeout === undefined) {
          pending.restart = start
        }

        // A default timeout made while the link is down starts when it goes out.
        if (!waiting || !pending.restart) {
          start()
        }
      }

      // Abort drops the pending call immediately (no dangling resolver/timer);
      // server-side cancellation is a separate cooperative RPC where it matters.
      if (signal) {
        onAbort = () => {
          const call = this.pending.get(id)

          if (call?.timer) {
            clearTimeout(call.timer)
          }

          this.pending.delete(id)
          detach()
          reject(new DOMException('Aborted', 'AbortError'))
        }

        signal.addEventListener('abort', onAbort, { once: true })
      }

      // Before the call itself, which may be large or take long to answer.
      if (
        !waiting &&
        socket &&
        this.resumable &&
        !this.checking?.() &&
        Date.now() - this.lastInboundAt >= QUIET_MS &&
        !this.uploading()
      ) {
        this.ask(socket)
      }

      this.pending.set(id, pending)

      if (waiting || !socket) {
        // The network can return just before the old deadline. Give a new
        // message time to finish the handshake, without keeping a dead link
        // alive indefinitely or reviving a suspended connection.
        const resume = this.resume

        if (
          resume &&
          !resume.paused &&
          !resume.extendedForSend &&
          Date.now() < resume.deadline &&
          (method === 'prompt.submit' || method === 'hexbot.rooms.send')
        ) {
          resume.extendedForSend = true
          resume.deadline = Date.now() + this.options.resumeWindowMs
          this.probe()
        }

        return
      }

      try {
        socket.send(frame)
      } catch (error) {
        // Delivery is ambiguous. Keep the same key, just as for an asynchronous drop.
        this.socketLost(socket, error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw !== 'string' && raw !== null && typeof raw === 'object') {
      this.handlePiece(raw as ArrayBuffer | ArrayBufferView)

      return
    }

    this.handleFrame(typeof raw === 'string' ? raw : String(raw))
  }

  /**
   * One piece of a large frame. Each is a sign of life while the whole is
   * still on its way, and the frame takes its place among the others when
   * its last piece arrives.
   */
  private handlePiece(data: ArrayBuffer | ArrayBufferView): void {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)

    if (bytes.length < 6 || bytes[0] !== PIECE) {
      return
    }

    const flags = bytes[1] ?? 0
    const id = (((bytes[2] ?? 0) << 24) | ((bytes[3] ?? 0) << 16) | ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0)) >>> 0
    const part = bytes.subarray(6)
    const last = (flags & PIECE_LAST) !== 0

    if (flags & PIECE_BACKGROUND) {
      // The daemon sends only so much of a background answer ahead of this.
      this.backgroundReceived += part.length

      if (last || this.backgroundReceived - this.backgroundReported >= RECEIVED_EVERY) {
        this.backgroundReported = this.backgroundReceived
        this.send({
          jsonrpc: '2.0',
          method: 'gateway.received',
          params: { background: this.backgroundReceived }
        })
      }
    }

    const parts = this.pieces.get(id) ?? []

    parts.push(part)

    if (!last) {
      this.pieces.set(id, parts)

      return
    }

    this.pieces.delete(id)

    let whole = parts[0] ?? new Uint8Array(0)

    if (parts.length > 1) {
      whole = new Uint8Array(parts.reduce((size, piece) => size + piece.length, 0))

      let offset = 0

      for (const piece of parts) {
        whole.set(piece, offset)
        offset += piece.length
      }
    }

    let text: string

    try {
      text = decodeUtf8(flags & PIECE_GZIP ? this.inflate(whole) : whole)
    } catch {
      // Advancing past an unread event would also skip it on every later resume.
      if (flags & PIECE_GZIP) {
        this.compressionFailed = true
      }

      this.invalidate('Cannot read a gateway response')

      return
    }

    this.handleFrame(text)
  }

  private inflate(bytes: Uint8Array): Uint8Array {
    if (!this.options.inflate) {
      throw new Error('gzip frame without an inflater')
    }

    return this.options.inflate(bytes)
  }

  /** Sends the reads the app is about to make, without waiting to be asked. */
  private askAhead(): void {
    this.anticipated.clear()

    for (const { method, params = {} } of this.options.anticipate ?? []) {
      const answer = this.request(method, params)

      // Nobody may ever take it; a failure then is nobody's.
      answer.catch(() => undefined)
      this.anticipated.set(signature(method, params), { asked: Date.now(), answer })
    }
  }

  /** Writes one frame if the socket is open; a lost one is made up for on resume. */
  private send(frame: unknown): boolean {
    const socket = this.socket

    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return false
    }

    try {
      socket.send(JSON.stringify(frame))

      return true
    } catch {
      return false
    }
  }

  private handleFrame(text: string): void {
    let frame: JsonRpcFrame

    try {
      frame = JSON.parse(text) as JsonRpcFrame
    } catch {
      this.invalidate('Cannot read a gateway response')

      return
    }

    if (this.lastPing && frame.id === this.lastPing.id) {
      this.roundTrip = Date.now() - this.lastPing.at
      this.lastPing = null
    }

    if (frame.id !== undefined && frame.id !== null) {
      const call = this.pending.get(frame.id)

      if (!call) {
        return
      }

      this.clearPending(frame.id)

      if (frame.error) {
        call.reject(
          new JsonRpcGatewayError(frame.error.message || 'The daemon could not complete that request', {
            code: typeof frame.error.code === 'number' ? frame.error.code : undefined,
            data: frame.error.data
          })
        )
      } else {
        call.resolve(frame.result)
      }

      return
    }

    // The first delta carries the session, message, turn and other fields.
    // Later ones may carry just their position and text until a field changes.
    if (frame.method === 'delta') {
      const base = this.deltaBase
      const { seq, text } = (frame.params ?? {}) as { seq?: unknown; text?: unknown }

      if (!base || typeof seq !== 'number' || typeof text !== 'string') {
        this.invalidate('Cannot continue a streamed message')

        return
      }

      const params = { ...base, seq, payload: { ...base.payload, text } }
      frame = { method: 'event', params }
    } else if (frame.method === 'event') {
      const event = frame.params
      this.deltaBase = event && (event.type === 'message.delta' || event.type === 'reasoning.delta')
        ? { ...event, payload: { ...(event.payload as Record<string, unknown>), text: '' } }
        : undefined
    }

    if (frame.method === 'event' && frame.params?.type) {
      if (frame.params.type === 'gateway.ready') {
        const ready = (frame.params.payload ?? {}) as {
          flow?: unknown
          replay_epoch?: unknown
          resume?: unknown
          resumed?: { complete?: unknown }
          seq?: unknown
        }

        const epoch = typeof ready.replay_epoch === 'string' ? ready.replay_epoch : ''
        const resume = this.resume

        this.flow = ready.flow === true

        if (resume) {
          // The new socket of a connection that never closed. It continues
          // only if this is the same daemon process and nothing was missed;
          // the app is never told a connection started.
          const continues = ready.resumed?.complete === true && epoch !== '' && epoch === this.replayEpoch

          if (continues && this.gatewayReadyAdvertisesHeartbeat(ready) && this.socket) {
            this.startHeartbeat(this.socket)
          }

          resume.settle?.(continues ? undefined : new ResumeRefused('The daemon cannot continue this connection'))

          return
        }

        this.resumable = ready.resume === true

        if (this.gatewayReadyAdvertisesHeartbeat(ready)) {
          const socket = this.socket

          if (socket) {
            this.startHeartbeat(socket)
          }
        }

        if (epoch) {
          this.adoptReplayEpoch(epoch)
        }

        // Where this connection's events start: a resume before any event
        // arrived continues from here, not from the daemon's whole history.
        if (typeof ready.seq === 'number' && ready.seq > this.lastSeq) {
          this.lastSeq = ready.seq
        }

        // Lossless reconnect: drain events emitted while we were disconnected,
        // up to where this socket's live events begin, so streamed text that
        // also comes live is never shown twice. Fire-and-forget so connect()
        // latency is unaffected; only runs when we actually observed seq'd
        // events before the drop.
        void this.fetchReplay(typeof ready.seq === 'number' ? ready.seq : undefined)
      }

      // Something changed on the daemon: an answer asked for before it may be
      // out of date, so the app's own call asks again.
      if (frame.params.type !== 'gateway.ready' && this.anticipated.size) {
        this.anticipated.clear()
      }

      const sid = frame.params.session_id
      const seqValue = (frame.params as { seq?: unknown }).seq

      if (this.replayHold && sid && typeof seqValue === 'number' && this.replayHold.has(sid)) {
        // Replay in flight for this session: park the frame; flushReplayHold
        // dispatches it after the replayed gap, gated on seq. The client
        // holds it now, so a resume continues after it; the session's own
        // watermark waits for the replay.
        this.replayHold.get(sid)?.push(frame.params)

        if (seqValue > this.lastSeq) {
          this.lastSeq = seqValue
        }

        return
      }

      this.recordSeq(frame.params)
      this.dispatchEvent(frame.params)
    }
  }

  /**
   * Track each session's last observed event seq. Events without a seq
   * (legacy backend, session-less globals) leave the map untouched.
   */
  private recordSeq(event: GatewayEvent): void {
    const sid = event.session_id
    const seq = (event as { seq?: unknown }).seq

    if (typeof seq === 'number' && Number.isFinite(seq) && seq > this.lastSeq) {
      this.lastSeq = seq
    }

    if (!sid || typeof seq !== 'number' || !Number.isFinite(seq)) {
      return
    }

    const prev = this.lastSeenSeq.get(sid) ?? 0

    if (seq > prev) {
      this.lastSeenSeq.set(sid, seq)
    }
  }

  /** Test/telemetry hook: current last-seen seq map snapshot. */
  getSeqWatermarks(): Record<string, number> {
    return Object.fromEntries(this.lastSeenSeq)
  }

  /**
   * After a reconnect, ask the gateway to replay every event newer than our
   * per-session watermarks. Replayed frames go through the SAME dispatchEvent
   * path as live frames — dedupe happens naturally because recordSeq ignores
   * non-increasing seqs and downstream stores key on event identity.
   * Best-effort: failures are swallowed (the next reconnect retries).
   */
  private async fetchReplay(until?: number): Promise<void> {
    if (this.replayInFlight || this.lastSeenSeq.size === 0) {
      return
    }

    this.replayInFlight = true
    // Park live frames for the sessions we're about to replay so a frame
    // racing the replay response can't dispatch ahead of (or duplicate) the
    // gap events. Sessions without watermarks are unaffected.
    const hold = new Map<string, GatewayEvent[]>()

    for (const sid of this.lastSeenSeq.keys()) {
      hold.set(sid, [])
    }

    this.replayHold = hold

    try {
      const entries = Object.entries(this.getSeqWatermarks())

      // One RPC per known session keeps params flat; sessions are few (<20).
      const results = await Promise.allSettled(
        entries.map(([sid, lastSeen]) =>
          this.request<{ events?: Array<{ type: string; session_id?: string; seq?: number; payload?: unknown }> }>(
            'session.events.since',
            until === undefined ? { session_id: sid, last_seen: lastSeen } : { session_id: sid, last_seen: lastSeen, until },
            REPLAY_REQUEST_TIMEOUT_MS
          )
        )
      )

      for (const result of results) {
        if (result.status !== 'fulfilled' || !Array.isArray(result.value?.events)) {
          continue
        }

        const epoch = (result.value as { epoch?: unknown }).epoch

        if (typeof epoch === 'string' && epoch && this.replayEpoch && epoch !== this.replayEpoch) {
          // Backend restarted: its seq numbering reset, so our watermarks —
          // and this replay window — are meaningless. Drop them and start
          // fresh under the new epoch.
          this.adoptReplayEpoch(epoch)

          continue
        }

        if (typeof epoch === 'string' && epoch && !this.replayEpoch) {
          this.replayEpoch = epoch
        }

        for (const event of result.value.events) {
          if (!event?.type) {
            continue
          }

          this.dispatchIfNewer(event as GatewayEvent)
        }
      }
    } catch {
      // Replay is an optimization over lossy-reconnect; never surface errors.
    } finally {
      this.flushReplayHold()
      this.replayInFlight = false
    }
  }

  /**
   * Dispatch an event only when its seq advances the session watermark.
   * Seq-less events always dispatch (no ordering contract to violate).
   */
  private dispatchIfNewer(event: GatewayEvent): void {
    const sid = event.session_id
    const seq = (event as { seq?: unknown }).seq

    if (sid && typeof seq === 'number' && Number.isFinite(seq)) {
      const prev = this.lastSeenSeq.get(sid) ?? 0

      if (seq <= prev) {
        return
      }

      this.lastSeenSeq.set(sid, seq)

      if (seq > this.lastSeq) {
        this.lastSeq = seq
      }
    }

    this.dispatchEvent(event)
  }

  /**
   * Record the server's replay epoch; on change (backend restart) the old
   * seq watermarks describe a numbering that no longer exists — clear them
   * so the next reconnect doesn't silently believe it missed nothing.
   */
  private adoptReplayEpoch(epoch: string): void {
    if (this.replayEpoch === epoch) {
      return
    }

    if (this.replayEpoch !== null) {
      this.lastSeenSeq.clear()
      this.lastSeq = 0
    }

    this.replayEpoch = epoch
  }

  /** Release frames parked during a replay fetch, seq-gated against dupes. */
  private flushReplayHold(): void {
    const hold = this.replayHold
    this.replayHold = null

    if (!hold) {
      return
    }

    for (const parked of hold.values()) {
      for (const event of parked) {
        this.dispatchIfNewer(event)
      }
    }
  }

  private gatewayReadyAdvertisesHeartbeat(payload: unknown): boolean {
    return Boolean(payload && typeof payload === 'object' && (payload as { heartbeat?: unknown }).heartbeat === true)
  }

  private startHeartbeat(socket: WebSocketLike): void {
    this.stopHeartbeat()
    this.lastInboundAt = Date.now()
    this.lastBuffered = 0
    this.awaitingSince = null
    // The first one times this socket's round trip.
    this.ping(socket)

    const interval =
      this.options.heartbeatIntervalMs ??
      (this.resumable ? DEFAULT_HEARTBEAT_INTERVAL_MS : LEGACY_HEARTBEAT_INTERVAL_MS)

    const deadline =
      this.options.heartbeatDeadlineMs ??
      (this.resumable ? DEFAULT_HEARTBEAT_DEADLINE_MS : LEGACY_HEARTBEAT_DEADLINE_MS)

    if (interval <= 0 || deadline <= 0) {
      return
    }

    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
        return
      }

      const now = Date.now()
      // An upload still leaving is a link still working, even with nothing coming back.
      const buffered = typeof socket.bufferedAmount === 'number' ? socket.bufferedAmount : 0

      if (buffered < this.lastBuffered) {
        this.awaitingSince = null
      }

      this.lastBuffered = buffered

      // A ping went out and nothing at all came back for the whole deadline.
      if (this.awaitingSince !== null && now - this.awaitingSince >= deadline) {
        this.socketLost(socket, new Error('WebSocket heartbeat acknowledgement timed out'))

        return
      }

      // A stream is its own sign of life. A silent link needs only one
      // unanswered ping to start the deadline.
      if (this.awaitingSince !== null || now - this.lastInboundAt < interval) {
        return
      }

      if (!this.ask(socket)) {
        this.socketLost(socket, new Error('WebSocket heartbeat could not be sent'))

        return
      }

      this.awaitingSince ??= now
    }, interval)
  }

  private ping(socket: WebSocketLike): boolean {
    const id = `heartbeat-${++this.heartbeatSequence}`

    try {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'gateway.ping', params: {} }))
      this.lastPing = { at: Date.now(), id }

      return true
    } catch {
      return false
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /** Tells a daemon that reads reports how many messages this socket has read. */
  private acknowledge(socket: WebSocketLike): void {
    if (!this.flow || this.socket !== socket) {
      return
    }

    if (this.receivedSinceAck >= ACK_BYTES) {
      this.sendAck(socket)
    } else if (this.ackTimer === null) {
      this.ackTimer = setTimeout(() => this.sendAck(socket), ACK_DELAY_MS)
    }
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer)
      this.ackTimer = null
    }
  }

  private sendAck(socket: WebSocketLike): void {
    this.clearAckTimer()

    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      return
    }

    this.receivedSinceAck = 0

    try {
      socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'gateway.ack', params: { n: this.received } }))
    } catch {
      // The close handler takes over.
    }
  }

  /**
   * This connection's socket is gone. If the daemon resumes and the caller
   * gave a way to reopen, the connection stays open and gets a new socket;
   * otherwise it closes and every waiting call fails, as it always did.
   */
  private socketLost(
    socket: WebSocketLike,
    error: Error,
    code?: number,
    paused = false,
    address?: string
  ): void {
    if (this.socket !== socket) {
      return
    }

    this.socket = null
    this.stopHeartbeat()
    this.clearAckTimer()
    this.pieces.clear()

    try {
      socket.close()
    } catch {
      // The generation was already invalidated; the reconnect owner can redial.
    }

    const resume = this.resume

    if (resume) {
      // The socket of a resume in progress: that attempt failed.
      if (code !== undefined && NO_RESUME.has(code)) {
        resume.fatal = true
      }

      resume.settle?.(error)

      return
    }

    if (
      this.state === 'open' &&
      this.resumable &&
      this.options.reopen &&
      this.options.resumeWindowMs > 0 &&
      !(code !== undefined && NO_RESUME.has(code))
    ) {
      this.startResume(error, Date.now() + this.options.resumeWindowMs, paused, false, address)

      return
    }

    this.setState('closed')
    this.rejectAllPending(error)
  }

  private startResume(error: Error, deadline: number, paused: boolean, extendedForSend = false, address?: string): void {
    const resume: Resume = { address, attempt: 0, deadline, error, extendedForSend, fatal: false, paused, run: ++this.resumeRuns }
    this.resume = resume

    for (const call of this.pending.values()) {
      if (call.restart && call.timer !== undefined) {
        clearTimeout(call.timer)
        call.timer = undefined
      }
    }

    if (paused) {
      resume.timer = setTimeout(() => this.close(), Math.max(0, deadline - Date.now()))
    } else {
      void this.attemptResume(resume.run)
    }

    this.setLink('down')
  }

  private async attemptResume(run: number): Promise<void> {
    const resume = this.resume
    const current = () => this.resume === resume && resume?.run === run

    if (!resume || !current()) {
      return
    }

    resume.attempt += 1

    try {
      if (Date.now() >= resume.deadline) {
        throw new ResumeRefused('Resume window expired')
      }

      const held = resume.address

      resume.address = undefined

      const address = held ?? await new Promise<null | string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('reopen timed out')), this.resumeAttemptMs())

        this.options.reopen!(resume.attempt).then(
          value => {
            clearTimeout(timer)
            resolve(value)
          },
          reason => {
            clearTimeout(timer)
            reject(reason instanceof Error ? reason : new Error(String(reason)))
          }
        )
      })

      if (!current()) {
        return
      }

      if (!address || Date.now() >= resume.deadline) {
        throw new ResumeRefused('The connection owner gave up')
      }

      await this.openSocket(address, true)

      if (!current()) {
        return
      }

      // Same daemon process, nothing missed: the events it kept follow this
      // frame in order, and every call still waiting goes out again under its
      // key. A socket that went in the meantime, or a call that cannot go
      // out, makes this attempt fail like any other.
      const socket = this.socket

      if (!socket || socket.readyState !== WebSocket.OPEN || Date.now() >= resume.deadline) {
        throw new Error(this.options.closedErrorMessage)
      }

      for (const call of this.pending.values()) {
        socket.send(call.frame)
      }
    } catch (error) {
      if (!current()) {
        return
      }

      const socket = this.socket

      if (socket) {
        this.socket = null

        try {
          socket.close()
        } catch {
          // ignore
        }
      }

      const left = resume.deadline - Date.now()

      if (resume.fatal || error instanceof ResumeRefused || left <= 0) {
        this.endResume()
        this.setState('closed')
        this.rejectAllPending(resume.error)

        return
      }

      const backoff =
        RESUME_BACKOFF_MS[Math.min(resume.attempt, RESUME_BACKOFF_MS.length - 1)] ?? 2_000

      resume.timer = setTimeout(
        () => {
          resume.timer = undefined
          void this.attemptResume(run)
        },
        Math.min(left, backoff * (0.75 + Math.random() / 2))
      )

      return
    }

    this.resume = null

    for (const call of this.pending.values()) {
      if (call.restart && call.timer === undefined) {
        call.restart()
      }
    }

    this.setLink('up')
  }

  /** How long one step of a resume may take: never past the resume window. */
  private resumeAttemptMs(): number {
    const left = (this.resume?.deadline ?? Infinity) - Date.now()

    return Math.max(1, Math.min(RESUME_ATTEMPT_MS, left))
  }

  private endResume(): void {
    const resume = this.resume

    if (!resume) {
      return
    }

    if (resume.timer !== undefined) {
      clearTimeout(resume.timer)
    }

    this.resume = null
    this.resumeRuns += 1
    resume.settle?.(new Error(this.options.closedErrorMessage))
    this.link = 'up'
  }

  private setLink(link: LinkState): void {
    if (this.link === link) {
      return
    }

    this.link = link

    for (const handler of this.linkHandlers) {
      handler(link)
    }
  }

  private clearPending(id: GatewayRequestId): void {
    const call = this.pending.get(id)

    if (call?.timer) {
      clearTimeout(call.timer)
    }

    this.pending.delete(id)
  }

  private dispatchEvent(event: GatewayEvent): void {
    for (const handler of this.eventHandlers.get(event.type) ?? []) {
      handler(event)
    }

    for (const handler of this.eventHandlers.get(ANY) ?? []) {
      handler(event)
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, call] of this.pending) {
      if (call.timer) {
        clearTimeout(call.timer)
      }

      call.reject(error)
      this.pending.delete(id)
    }
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) {
      return
    }

    this.state = state

    for (const handler of this.stateHandlers) {
      handler(state)
    }
  }
}
