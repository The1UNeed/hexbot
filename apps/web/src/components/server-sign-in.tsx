import { useState } from 'react'

import { accountsDisconnect, connectorsTest } from '../lib/api'
import type { Connector } from '../lib/types'

import { AccountSignInPanel } from './account-sign-in'
import { Button } from './ui/button'
import { confirm } from './ui/confirm'

/**
 * An MCP server's browser sign-in: the sign-in itself, or who holds one and
 * Sign out. Nothing for a server that isn't known to need one.
 */
export function ServerSignIn({
  connector,
  onChange
}: {
  connector: Connector
  /** Reloads what shows the server, once it is signed in or out. */
  onChange: () => Promise<unknown>
}) {
  const [error, setError] = useState<null | string>(null)
  const signIn = connector.mcp?.sign_in

  if (!signIn) {
    return null
  }

  const run = (action: () => Promise<unknown>) => {
    setError(null)
    void action()
      .catch(cause => setError(cause instanceof Error ? cause.message : String(cause)))
      .then(onChange)
      .catch(() => undefined)
  }

  return (
    <div className="grid gap-3">
      {signIn.signed_in ? (
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate">Signed in</span>
          <Button
            onClick={() =>
              void confirm({
                detail: `Bots lose ${connector.name} until you sign in again.`,
                title: `Sign out of ${connector.name}?`
              }).then(yes => (yes ? run(() => accountsDisconnect(signIn.service)) : undefined))
            }
            size="sm"
            variant="ghost"
          >
            Sign out
          </Button>
        </div>
      ) : (
        <>
          <p className="text-muted">
            {signIn.expired
              ? `The sign-in stopped working. Sign in again; the bots that had ${connector.name} keep it.`
              : `${connector.name} opens in your browser and asks what to allow. The sign-in stays on this daemon; bots never see it.`}
          </p>
          <AccountSignInPanel
            name={connector.name}
            // The test counts its tools, and says so when it still won't connect.
            onDone={() =>
              run(() =>
                connectorsTest(connector.id).then(test => {
                  if (!test.ok) {
                    throw new Error(test.message)
                  }
                })
              )
            }
            service={signIn.service}
          />
        </>
      )}
      {error ? (
        <p className="text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
