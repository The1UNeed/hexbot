/**
 * A dropped connection never takes the app away. The page keeps what it
 * shows and stays usable; this small notice at the top says what is going
 * on. It has two forms:
 *
 * - the socket is being replaced underneath the connection (`link` is
 *   `down`): calls wait and events continue once it is back, so there is
 *   nothing to decide. It shows only after a moment, since most of these are
 *   over before anyone would read it.
 * - the connection itself ended and the supervisor is reconnecting: it says
 *   so at once and offers Reconnect now and another daemon.
 *
 * A daemon that never answered still gets the full card
 * (`connection-lost.tsx`): there is no page to keep.
 */

import { useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { Button } from '../components/ui/button'
import { useConnection } from '../stores/connection'

import { reconnectNow } from './connection-lost'

/** A replaced socket shorter than this is never mentioned. */
export const QUIET_MS = 1_500

export type ConnectionNoticeKind = 'link' | 'lost'

/** Which notice to show, or null. */
export function useConnectionNotice(): ConnectionNoticeKind | null {
  const status = useConnection(state => state.status)
  const link = useConnection(state => state.link)
  const target = useConnection(state => state.target)
  const pathname = useRouterState({ select: state => state.location.pathname })
  const waiting = status === 'connected' && link === 'down'
  const [waited, setWaited] = useState(false)

  useEffect(() => {
    if (!waiting) {
      setWaited(false)

      return
    }

    const timer = setTimeout(() => setWaited(true), QUIET_MS)

    return () => clearTimeout(timer)
  }, [waiting])

  if (!target || pathname === '/connect') {
    return null
  }

  if (status === 'reconnecting') {
    return 'lost'
  }

  return waiting && waited ? 'link' : null
}

export function ConnectionNotice({ kind }: { kind: ConnectionNoticeKind }) {
  const navigate = useNavigate()
  const attempt = useConnection(state => state.attempt)
  const proofError = useConnection(state => state.proofError)
  const daemon = useConnection(state => state.daemon)
  const [busy, setBusy] = useState(false)
  const name = daemon?.daemon_name || 'the daemon'

  const reconnect = async () => {
    setBusy(true)

    try {
      await reconnectNow()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-[100] flex justify-center px-4">
      <div
        className="hex-rise hex-no-drag pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-[18px] border border-border bg-surface py-1.5 pr-1.5 pl-4 text-secondary text-foreground shadow-popup"
        data-kind={kind}
        data-testid="connection-notice"
      >
        <span role="status">
          {kind === 'link'
            ? `Reconnecting to ${name}…`
            : proofError?.message ||
              (attempt > 0
                ? `Connection lost. Reconnecting, attempt ${attempt}…`
                : 'Connection lost.')}
        </span>
        {kind === 'lost' ? (
          <span className="flex items-center gap-1">
            <Button busy={busy} onClick={() => void reconnect()} size="sm" variant="pill">
              Reconnect now
            </Button>
            <Button onClick={() => void navigate({ to: '/connect' })} size="sm" variant="ghost">
              Connect to another daemon
            </Button>
          </span>
        ) : (
          // Keeps the pill's shape without anything to press.
          <span aria-hidden className="h-[30px] w-2.5" />
        )}
      </div>
    </div>
  )
}
