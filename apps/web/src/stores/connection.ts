/**
 * Connection target and status. The supervisor in `src/lib/connection.ts`
 * writes here; components only read.
 */

import type { DeviceProofError, LinkState } from '@hermes/shared'
import { create } from 'zustand'

import type { ConnectionStatus, ConnectionTarget, DaemonInfo } from '../lib/types'

const TARGET_KEY = 'hexbot.target'

export interface ConnectionState {
  attempt: number
  clearTarget: () => void
  /** Counts connections that got through; it moves on at every reconnect. */
  connects: number
  daemon: DaemonInfo | null
  error: null | string
  proofError: DeviceProofError | null
  /** `replay_epoch` from the last `gateway.ready`. */
  epoch: null | string
  /**
   * `down` while a connected app waits for a new socket to the same daemon.
   * Nothing else changes: the page keeps what it shows, calls wait, and
   * events continue where they stopped.
   */
  link: LinkState
  /** When the link last came back up; 0 if it never went down. */
  linkUpAt: number
  /** The socket was replaced: what belongs to one socket, such as media links, is read again. */
  resumed: () => void
  setLink: (link: LinkState) => void
  setDaemon: (daemon: DaemonInfo | null) => void
  setEpoch: (epoch: null | string) => void
  setStatus: (
    status: ConnectionStatus,
    options?: { attempt?: number; error?: null | string; proofError?: DeviceProofError | null }
  ) => void
  setTarget: (target: ConnectionTarget | null) => void
  status: ConnectionStatus
  target: ConnectionTarget | null
}

function isTarget(value: unknown): value is ConnectionTarget {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as Record<string, unknown>

  if (candidate.kind === 'local') {
    return candidate.origin === undefined || typeof candidate.origin === 'string'
  }

  return (
    candidate.kind === 'remote' &&
    typeof candidate.host === 'string' &&
    typeof candidate.port === 'number' &&
    typeof candidate.deviceToken === 'string' &&
    typeof candidate.tls === 'boolean'
  )
}

/** The stored target, including the device token for remote daemons. */
export function readStoredTarget(): ConnectionTarget | null {
  if (typeof localStorage === 'undefined') {
    return null
  }

  try {
    const raw = localStorage.getItem(TARGET_KEY)

    if (!raw) {
      return resolveOriginTarget()
    }

    const parsed: unknown = JSON.parse(raw)

    return isTarget(parsed) ? parsed : null
  } catch {
    return resolveOriginTarget()
  }
}

/** Adopt a daemon-served web bundle without persisting its origin-bound target. */
function resolveOriginTarget(): ConnectionTarget | null {
  const e2eTarget = typeof window !== 'undefined' ? window.hexbot?.e2eTarget : undefined

  if (e2eTarget) {
    return { kind: 'local', origin: e2eTarget }
  }

  // `pnpm dev` serves the bundle from Vite and proxies a loopback daemon
  // behind the page origin (VITE_HEXBOT_ORIGIN, scripts/dev/run.mjs); the
  // daemon's one-time sign-in link sets the cookie.
  if (typeof window !== 'undefined' && !window.hexbot && import.meta.env?.VITE_HEXBOT_ORIGIN) {
    return { kind: 'local' }
  }

  if (
    typeof window !== 'undefined' &&
    !window.hexbot &&
    window.location.protocol.startsWith('http') &&
    typeof window.__HERMES_AUTH_REQUIRED__ !== 'undefined'
  ) {
    return { kind: 'local' }
  }

  return null
}

export function writeStoredTarget(target: ConnectionTarget | null): void {
  if (typeof localStorage === 'undefined') {
    return
  }

  try {
    if (target) {
      localStorage.setItem(TARGET_KEY, JSON.stringify(target))
    } else {
      localStorage.removeItem(TARGET_KEY)
    }
  } catch {
    // A blocked storage (private mode) only costs us the saved target.
  }
}

export const useConnection = create<ConnectionState>(set => ({
  attempt: 0,
  connects: 0,
  daemon: null,
  epoch: null,
  error: null,
  link: 'up',
  linkUpAt: 0,
  proofError: null,
  status: 'idle',
  target: readStoredTarget(),

  setLink(link) {
    set(state => ({ link, linkUpAt: link === 'up' && state.link === 'down' ? Date.now() : state.linkUpAt }))
  },

  resumed() {
    set(state => ({
      connects: state.connects + 1,
      link: 'up',
      linkUpAt: state.link === 'down' ? Date.now() : state.linkUpAt
    }))
  },

  setStatus(status, options = {}) {
    set(state => ({
      attempt: options.attempt ?? state.attempt,
      connects:
        status === 'connected' && state.status !== 'connected' ? state.connects + 1 : state.connects,
      error:
        options.error === undefined ? (status === 'connected' ? null : state.error) : options.error,
      // Any other status is its own story: the link only matters while connected.
      link: status === 'connected' ? state.link : 'up',
      proofError: options.proofError ?? null,
      status
    }))
  },

  setTarget(target) {
    writeStoredTarget(target)
    set(state => (state.target === target ? { target } : { daemon: null, epoch: null, target }))
  },

  clearTarget() {
    writeStoredTarget(null)
    set({ daemon: null, epoch: null, target: null })
  },

  setDaemon(daemon) {
    set({ daemon })
  },

  setEpoch(epoch) {
    set(state => (state.epoch === epoch ? { epoch } : { daemon: null, epoch }))
  }
}))

export function connectionActions(): ConnectionState {
  return useConnection.getState()
}

/** Keep local drafts across socket replacements only while they belong to
 * the same daemon. Its installation is unknown during a new handshake. */
export function onDaemonChange(clear: () => void) {
  let { daemon } = useConnection.getState()

  return useConnection.subscribe((next, previous) => {
    // Older daemons may provide neither an installation ID nor a replay epoch.
    const unidentified = !next.daemon && !next.epoch && !daemon?.install_id

    if (
      next.target !== previous.target ||
      next.epoch !== previous.epoch ||
      next.status === 'unauthorized' ||
      next.status === 'idle' ||
      unidentified ||
      (next.daemon && daemon && next.daemon.install_id !== daemon.install_id)
    ) {
      clear()
    }

    daemon = next.daemon ?? daemon
  })
}

/** Guards personal-data RPCs against a stopped, revoked or replaced connection. */
let readGeneration = 0

export function invalidateConnectionReads(): void {
  readGeneration++
}

export function connectionRead(): () => boolean {
  const mine = readGeneration
  const { target, epoch } = useConnection.getState()

  return () =>
    mine === readGeneration &&
    target === useConnection.getState().target &&
    epoch === useConnection.getState().epoch
}
