/**
 * Full-window card for a daemon that never answered: the app has nothing of
 * that daemon to show yet, so its pages wait behind this, `inert`, until the
 * supervisor connects. It borrows the welcome and connect screens' card and
 * `hex-rise` entrance so it reads as "back at the door", not as a crash.
 *
 * A connection that was there and dropped never comes here: the page stays
 * and `connection-notice.tsx` says what is happening.
 */

import { useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'

import { Button } from '../components/ui/button'
import { HexbotMark } from '../components/ui/wordmark'
import { getBridge, hasLocalRuntime } from '../lib/bridge'
import { getSupervisor, setLocalDaemonPort } from '../lib/connection'
import { useConnection } from '../stores/connection'

const STARTING_PAGES = ['/connect', '/onboarding']

/** True while the client has a daemon it cannot reach. */
export function useConnectionLost(): boolean {
  const status = useConnection(state => state.status)
  const target = useConnection(state => state.target)
  const pathname = useRouterState({ select: state => state.location.pathname })

  if (!target || pathname === '/connect') {
    return false
  }

  // Only the app pages wait: the starting pages handle first contact themselves.
  return status === 'offline' && !STARTING_PAGES.includes(pathname)
}

/** Try again now. The full package owns its daemon: bring it back first. */
export async function reconnectNow(): Promise<void> {
  const target = useConnection.getState().target

  if (target?.kind === 'local' && !target.origin && hasLocalRuntime()) {
    await getBridge()!
      .daemon.start()
      .then(result => setLocalDaemonPort(result.port))
      .catch(() => undefined)
  }

  await getSupervisor().retryNow()
}

export function ConnectionLost() {
  const navigate = useNavigate()
  const attempt = useConnection(state => state.attempt)
  const proofError = useConnection(state => state.proofError)
  const daemon = useConnection(state => state.daemon)
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)

  useEffect(() => dialog.current?.focus(), [])

  const reconnect = async () => {
    setBusy(true)

    try {
      await reconnectNow()
    } finally {
      setBusy(false)
    }
  }

  const name = daemon?.daemon_name || 'the daemon'

  return (
    <div
      aria-labelledby="connection-lost-title"
      aria-modal
      className="hex-fade fixed inset-0 z-[100] grid place-items-center bg-background/80 p-6 text-foreground outline-none backdrop-blur-sm"
      data-testid="connection-lost"
      ref={dialog}
      role="alertdialog"
      tabIndex={-1}
    >
      <div aria-hidden className="hex-drag absolute inset-x-0 top-0 h-11" />
      <div className="hex-rise w-full max-w-[420px] space-y-5 rounded-window border border-border bg-surface p-6 text-center shadow-popup">
        <HexbotMark className="mx-auto" mood="sleeping" size={56} />
        <div>
          <h1
            className="text-[length:var(--text-title)] font-semibold"
            id="connection-lost-title"
          >
            Connection lost
          </h1>
          <p className="mt-1 text-secondary text-muted">
            {proofError?.message || `Hexbot cannot reach ${name}.`}
          </p>
        </div>
        <p className="text-secondary text-muted" role="status">
          {attempt > 0 ? `Reconnecting, attempt ${attempt}…` : 'Retry when ready.'}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button busy={busy} onClick={() => void reconnect()} variant="primary">
            Reconnect now
          </Button>
          <Button onClick={() => void navigate({ to: '/connect' })}>
            Connect to another daemon
          </Button>
        </div>
      </div>
    </div>
  )
}
