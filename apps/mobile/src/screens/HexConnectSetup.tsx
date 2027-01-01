import { useEffect, useRef, useState } from 'react'
import { AppState, Linking, StyleSheet, View } from 'react-native'

import type { ConnectRegistration, ConnectStatus } from '../../../web/src/lib/types'
import { CONNECT_ORIGIN } from '../core/links'
import { HttpError, verifyTunnel } from '../core/transport'
import type { useMobile } from '../core/useMobile'
import { Banner, Button, confirm, Group, Row, Text } from '../ui'

type Mobile = Pick<
  ReturnType<typeof useMobile>,
  'active' | 'connection' | 'rpc' | 'sameSession' | 'setRemote'
>
type Pending = ConnectRegistration & { expires: number }

/** A QR can point to any computer. Never launch an arbitrary app link it returns. */
function approval(registration: ConnectRegistration) {
  const url = new URL(registration.verify_url)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/connect/approve' ||
    !registration.device_code ||
    !/^[A-Z2-9]{4}-?[A-Z2-9]{4}$/.test(registration.user_code) ||
    url.searchParams.get('code') !== registration.user_code
  )
    throw new Error('The daemon returned an invalid Hex Connect approval link.')
  return `${url.origin}/connect/approve?code=${registration.user_code}`
}

/** First run and Settings use the same registration and per-phone route. */
export function HexConnectSetup({ mobile, onDone }: { mobile: Mobile; onDone?: () => void }) {
  const { active, rpc, sameSession, setRemote, connection } = mobile
  const [status, setStatus] = useState<ConnectStatus>()
  const [pending, setPending] = useState<Pending>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const running = useRef(false)
  const mounted = useRef(false)
  const ready = connection === 'connected'
  const enabled =
    status?.registered &&
    !!active?.remote &&
    active.remote.id === status.daemon_id &&
    active.remote.origin === `https://${status.tunnel_hostname}`

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const read = async () => {
    const result = await rpc<ConnectStatus>('hexbot.connect.status')
    setStatus(result)
    return result
  }
  const run = async (work: (current: () => boolean) => Promise<unknown>) => {
    if (running.current || !mounted.current) return
    running.current = true
    setBusy(true)
    setError('')
    const same = sameSession()
    try {
      await work(() => mounted.current && same())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      running.current = false
      setBusy(false)
    }
  }
  useEffect(() => {
    if (ready && !pending) void run(read)
  }, [ready])

  const enable = async (registered: ConnectStatus, current: () => boolean) => {
    if (!active || active.kind !== 'local' || !current()) return
    setChecking(true)
    try {
      // A newly approved address may take a moment to start answering.
      for (let attempt = 0; current(); attempt++) {
        const remote = await verifyTunnel(active.origin, registered).catch(e => {
          if (!(e instanceof TypeError || (e instanceof HttpError && e.status >= 500))) throw e
          if (attempt >= 5)
            throw new Error('The tunnel isn’t ready yet. Stay on this network and try again.')
          return null
        })
        if (remote) {
          if (current()) await setRemote(remote)
          return
        }
        await new Promise(resolve => setTimeout(resolve, 2000))
      }
    } finally {
      setChecking(false)
    }
  }
  const start = () =>
    run(async current => {
      const latest = await read()
      if (!current()) return
      if (latest.registered) return enable(latest, current)
      const registration = await rpc<ConnectRegistration>('hexbot.connect.register_start', {
        daemon_name: active?.name || 'Hexbot'
      })
      if (!current()) return
      const url = approval(registration)
      setPending({ ...registration, verify_url: url, expires: Date.now() + 600000 })
      // Self-hosted Connect users see the destination before choosing to open it.
      if (new URL(url).origin === CONNECT_ORIGIN) await Linking.openURL(url)
    })

  // On return from the browser, finish registration here without asking for a
  // second code. Never have two polls trying to collect the same approval.
  useEffect(() => {
    if (!pending || !ready || error) return
    const same = sameSession()
    const poll = () => {
      if (!same() || AppState.currentState === 'background') return
      void run(async current => {
        if (Date.now() >= pending.expires) {
          setPending(undefined)
          throw new Error('The approval code expired. Start again for a new code.')
        }
        const reply = await rpc<{ status: string }>('hexbot.connect.register_poll', {
          device_code: pending.device_code
        })
        if (!current() || reply.status === 'pending') return
        setPending(undefined)
        if (reply.status !== 'approved')
          throw new Error(
            reply.status === 'expired' ? 'The approval code expired.' : 'Registration was declined.'
          )
        await enable(await read(), current)
      })
    }
    const timer = setInterval(poll, Math.max(2, pending.interval || 5) * 1000)
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') poll()
    })
    return () => {
      clearInterval(timer)
      listener.remove()
    }
  }, [pending, ready, error])

  const disconnect = () => {
    const same = sameSession()
    confirm(
      'Disconnect Hex Connect',
      'Remote connections to this daemon will close for all devices.',
      () => {
        if (!same()) return
        void run(async current => {
          await rpc('hexbot.connect.disconnect')
          if (!current()) return
          if (active?.kind === 'local' && active.remote !== null) await setRemote(null)
          if (current()) await read()
        })
      }
    )
  }
  const local = active?.kind === 'local'
  return (
    <View style={styles.body}>
      {onDone ? (
        <View style={styles.intro}>
          <Text align="center" variant="title">
            {enabled ? 'Remote access is ready' : `Paired with ${active?.name}`}
          </Text>
          <Text align="center" tone="muted" variant="callout">
            {!ready
              ? 'Waiting to reconnect to your daemon.'
              : enabled
                ? 'This phone can reach your bots on Wi-Fi and away from home.'
                : 'Use Hex Connect to reach your bots away from home. You can also set it up later in Settings.'}
          </Text>
        </View>
      ) : status ? (
        <Group>
          <Row
            title={status.registered ? 'Registered' : 'Not connected'}
            subtitle={
              status.identity_error || status.last_error || status.tunnel_hostname || undefined
            }
            testID="connect-state"
          />
        </Group>
      ) : null}
      {error ? <Banner testID="connect-setup-error" message={error} /> : null}
      {pending ? (
        <>
          <Text align="center" variant="callout">
            Check that this code matches in your browser, approve the daemon, then return to Hexbot.
          </Text>
          <Text align="center" variant="title" selectable testID="connect-code">
            {pending.user_code}
          </Text>
          <Button
            wide
            testID="connect-approve"
            variant="secondary"
            disabled={busy}
            label={`Open ${new URL(pending.verify_url).host}`}
            onPress={() =>
              void run(async () => {
                await Linking.openURL(pending.verify_url)
              })
            }
          />
          {error ? (
            <Button
              testID="connect-retry"
              label="Check again"
              onPress={() =>
                void run(async current => {
                  const latest = await read()
                  if (latest.registered) {
                    setPending(undefined)
                    await enable(latest, current)
                  }
                })
              }
            />
          ) : (
            <Text align="center" tone="muted">
              Waiting for approval…
            </Text>
          )}
          {!onDone ? (
            <Button
              testID="connect-cancel"
              label="Cancel"
              variant="plain"
              disabled={busy}
              onPress={() => setPending(undefined)}
            />
          ) : null}
        </>
      ) : !enabled && (!status?.registered || local) ? (
        <Button
          wide
          testID="connect-setup"
          label={status?.registered ? 'Use Hex Connect' : 'Set up Hex Connect'}
          busy={busy}
          busyLabel={checking ? 'Checking remote access…' : 'Connecting…'}
          disabled={!ready}
          onPress={() => void start()}
        />
      ) : null}
      {onDone ? (
        <Button
          label={enabled ? 'Done' : 'Continue locally'}
          variant={enabled ? 'primary' : 'plain'}
          wide
          testID="connect-setup-done"
          onPress={onDone}
        />
      ) : (
        <>
          {local && (active.remote || (active.remote === undefined && status?.registered)) ? (
            <Button
              testID="connect-local-only"
              wide
              label="Use local network only"
              variant="secondary"
              disabled={busy}
              onPress={() => void run(() => setRemote(null))}
            />
          ) : null}
          {status?.registered ? (
            <Button
              testID="connect-disconnect"
              wide
              label="Disconnect Hex Connect"
              variant="destructive"
              disabled={busy || !ready}
              onPress={disconnect}
            />
          ) : null}
        </>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  body: { gap: 18, paddingTop: 12 },
  intro: { gap: 10, paddingHorizontal: 10, paddingBottom: 8 }
})
