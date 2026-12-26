import { useEffect, useRef, useState } from 'react'
import { Linking } from 'react-native'

import { onlyOnDaemon } from '../../../web/src/lib/plugin-rows'
import type { AccountSignIn } from '../../../web/src/lib/types'
import type { Connector, Rpc } from '../core/types'
import { confirm, Field, Group, Row, Text } from '../ui'

/**
 * An MCP server's browser sign-in, as in the web app. Nothing for a server
 * that isn't known to need one. The browser ends on an address of the
 * daemon's own computer, which a phone can't load, so it is pasted here.
 */
export function ServerSignIn({
  connector,
  disabled,
  onSignedIn,
  onSignOut,
  rpc
}: {
  connector: Connector
  disabled: boolean
  onSignedIn: () => void
  onSignOut: (service: string) => void
  rpc: Rpc
}) {
  const [login, setLogin] = useState<AccountSignIn | null>(null)
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const signIn = connector.mcp?.sign_in
  const pending = login?.status === 'pending' ? login.login_id : null
  // The sign-in still waiting, so an answer for one the user stopped is dropped.
  const active = useRef<string | null>(null)
  const settle = (next: AccountSignIn) => {
    if (active.current !== next.login_id) return
    setLogin(next)
    if (next.status === 'pending') return
    active.current = null
    if (next.status === 'done') onSignedIn()
    else setError(next.message || 'The sign-in did not finish. Try again.')
  }
  // The latest callbacks, so a parent that re-renders often never restarts the poll.
  const latest = useRef(settle)
  latest.current = settle

  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => {
      void rpc<AccountSignIn>('hexbot.accounts.sign_in_poll', { login_id: pending })
        .then(next => latest.current(next))
        .catch(() => undefined)
    }, 2_000)
    return () => clearInterval(timer)
  }, [pending, rpc])

  const stop = () => {
    const id = active.current
    active.current = null
    if (id) void rpc('hexbot.accounts.sign_in_cancel', { login_id: id }).catch(() => undefined)
  }
  // A sign-in still waiting when the page goes away is cancelled.
  useEffect(() => stop, [rpc])

  if (!signIn) return null

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }
  const start = async () => {
    const started = await rpc<AccountSignIn>('hexbot.accounts.sign_in_start', {
      service: signIn.service
    })
    active.current = started.login_id
    if (onlyOnDaemon(started.url)) {
      stop()
      throw new Error(
        `${connector.name}'s sign-in page opens only on the daemon's computer. Sign in there.`
      )
    }
    setAddress('')
    setLogin(started)
    await Linking.openURL(started.url)
  }
  const finish = async () => {
    if (!pending) return
    settle(
      await rpc<AccountSignIn>('hexbot.accounts.sign_in_finish', {
        login_id: pending,
        url: address.trim()
      })
    )
  }
  const off = disabled || busy

  return (
    <>
      <Group
        footer={
          pending
            ? `${connector.name} ends on a page that doesn't load on this phone. Copy that page's address and paste it here.`
            : signIn.signed_in
              ? undefined
              : signIn.expired
                ? `The sign-in stopped working. Sign in again; the bots that had ${connector.name} keep it.`
                : `${connector.name} opens in your browser and asks what to allow. The sign-in stays on this daemon; bots never see it.`
        }
        title="Sign-in"
      >
        {signIn.signed_in ? <Row testID="server-signed-in" title="Signed in" /> : null}
        {signIn.signed_in ? (
          <Row
            destructive
            disabled={off}
            onPress={() =>
              confirm('Sign out', `Bots lose ${connector.name} until you sign in again.`, () =>
                onSignOut(signIn.service)
              )
            }
            testID="server-sign-out"
            title="Sign out"
          />
        ) : null}
        {pending ? (
          <Field
            autoCapitalize="none"
            autoCorrect={false}
            label="Address the browser ended on"
            onChangeText={setAddress}
            testID="server-address"
            value={address}
          />
        ) : null}
        {pending ? (
          <Row
            disabled={off || !address.trim()}
            onPress={() => void run(finish)}
            testID="server-finish"
            title="Finish sign-in"
          />
        ) : null}
        {pending ? (
          <Row
            disabled={off}
            onPress={() => void run(() => Linking.openURL(login!.url))}
            testID="server-reopen"
            title="Open the page again"
          />
        ) : null}
        {pending ? (
          <Row
            onPress={() => {
              stop()
              setLogin(null)
              setError(null)
            }}
            testID="server-stop"
            title="Stop signing in"
          />
        ) : null}
        {!pending && !signIn.signed_in ? (
          <Row
            disabled={off}
            onPress={() => void run(start)}
            testID="server-sign-in"
            title={`Sign in to ${connector.name}`}
          />
        ) : null}
      </Group>
      {error ? (
        <Text testID="server-sign-in-error" tone="danger" variant="footnote">
          {error}
        </Text>
      ) : null}
    </>
  )
}
