import * as Clipboard from 'expo-clipboard'
import { useCallback, useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import Svg, { Path } from 'react-native-svg'

import type { WeChatLogin, WeChatState } from '../../../web/src/lib/types'
import {
  WECHAT_OWNER_NOTE,
  wechatAbout,
  wechatConnectedNote,
  wechatDisconnectDetail,
  wechatState
} from '../../../web/src/lib/wechat'
import type { Rpc } from '../core/types'
import { Button, Field, Group, Row, Text } from '../ui'
import { confirm } from '../ui/confirm'

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** The daemon's QR code, black on white in both themes so WeChat reads it. */
function QrCode({ qr }: { qr: NonNullable<WeChatLogin['qr']> }) {
  return (
    <View accessibilityLabel="WeChat QR code" accessible style={styles.code}>
      <Svg height={200} viewBox={`-3 -3 ${qr.size + 6} ${qr.size + 6}`} width={200}>
        <Path d={qr.path} fill="#000" />
      </Svg>
    </View>
  )
}

/** A bot's WeChat, as on the web: scan a code to connect it, see how it is, disconnect it. */
export function WeChatSettings({
  bot,
  changes,
  connected,
  name,
  onPlugins,
  rpc
}: {
  bot: string
  /** Counts `hexbot.wechat.changed`. */
  changes: number
  connected: boolean
  name: string
  onPlugins: () => void
  rpc: Rpc
}) {
  const [state, setState] = useState<WeChatState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)
  const link = state?.login?.url
  useEffect(() => setCopied(false), [link])
  // Only the newest read or change may say what the state is.
  const latest = useRef(0)

  const ask = useCallback(
    async (method: string, params: Record<string, unknown> = {}) => {
      const mine = ++latest.current
      try {
        const next = await rpc<WeChatState>(`hexbot.wechat.${method}`, { bot, ...params })
        if (mine !== latest.current) return
        setState(next)
        setError(null)
      } catch (cause) {
        if (mine === latest.current) setError(errorText(cause))
      }
    },
    [bot, rpc]
  )
  useEffect(() => {
    if (connected) void ask('get')
  }, [ask, changes, connected])
  useEffect(
    () => () => {
      latest.current++
    },
    []
  )

  const change = async (method: string, params?: Record<string, unknown>) => {
    setBusy(true)
    await ask(method, params)
    setBusy(false)
  }

  if (!state)
    return (
      <Text tone={error ? 'danger' : 'muted'}>
        {error
          ? /unknown method/i.test(error)
            ? 'Update the daemon to connect bots to WeChat.'
            : error
          : 'Loading WeChat'}
      </Text>
    )

  const { login, wechat } = state
  const about = (
    <Text tone="muted" variant="callout">
      {wechatAbout(name)}
    </Text>
  )
  const plugins = (title: string) => (
    <Row chevron onPress={onPlugins} testID="wechat-plugins" title={title} />
  )

  if (!state.enabled)
    return (
      <>
        {about}
        <Group footer="Turn it on in Settings, Plugins, then come back here to connect it.">
          <Row testID="wechat-off" title={`WeChat is off for ${name}.`} />
          {plugins('Open Plugins')}
        </Group>
      </>
    )

  const show = (label: string) => (
    <Button
      busy={busy}
      disabled={!connected}
      label={label}
      onPress={() => void change('connect')}
      testID="wechat-connect"
      wide
    />
  )
  const cancel = (
    <Button
      disabled={!connected}
      label="Cancel"
      onPress={() => void change('cancel')}
      testID="wechat-cancel"
      variant="plain"
      wide
    />
  )

  return (
    <>
      {about}
      {wechat ? (
        <Group footer={wechatConnectedNote(name)}>
          <Row
            subtitle={wechatState(wechat)}
            subtitleLines={4}
            subtitleTone={wechat.status === 'error' ? 'danger' : undefined}
            testID="wechat-state"
            title={name}
          />
        </Group>
      ) : null}
      {login?.state === 'scan' ? (
        <View style={styles.login}>
          {login.qr ? <QrCode qr={login.qr} /> : null}
          <Text align="center">In WeChat, tap +, then Scan, and point it at this code.</Text>
          <Text align="center" tone="muted" variant="footnote">
            {`Is WeChat on this phone? Copy the link, open it on another screen and scan it there. ${WECHAT_OWNER_NOTE}`}
          </Text>
          <Button
            label={copied ? 'Copied' : 'Copy link'}
            onPress={() => void Clipboard.setStringAsync(login.url).then(() => setCopied(true))}
            testID="wechat-copy-link"
            variant="secondary"
            wide
          />
          {cancel}
        </View>
      ) : null}
      {login?.state === 'scanned' ? (
        <View style={styles.login}>
          <Text align="center">Scanned. Confirm in WeChat to finish.</Text>
          {cancel}
        </View>
      ) : null}
      {login?.state === 'code' ? (
        <View style={styles.login}>
          <Group>
            <Field
              autoComplete="off"
              error={login.error}
              hint="WeChat shows them on the phone that scanned the code."
              keyboardType="number-pad"
              label="Digits from WeChat"
              onChangeText={setCode}
              placeholder="Type the digits"
              testID="wechat-code"
              value={code}
            />
          </Group>
          <Button
            busy={busy}
            disabled={!connected || !code.trim()}
            label="Continue"
            onPress={() => void change('verify', { code }).then(() => setCode(''))}
            testID="wechat-verify"
            wide
          />
          {cancel}
        </View>
      ) : null}
      {login?.state === 'failed' || (!login && wechat?.status !== 'online' && wechat?.status !== 'connecting') ? (
        <View style={styles.login}>
          {login?.error ? (
            <Text accessibilityRole="alert" align="center" tone="danger">
              {login.error}
            </Text>
          ) : null}
          {show(login ? 'Show a new code' : 'Show QR code')}
          <Text align="center" tone="muted" variant="footnote">
            {WECHAT_OWNER_NOTE}
          </Text>
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" tone="danger">
          {error}
        </Text>
      ) : null}
      <Group>
        {wechat ? (
          <Row
            destructive
            disabled={busy || !connected}
            onPress={() =>
              confirm('Disconnect', wechatDisconnectDetail(name), () => void change('disconnect'))
            }
            testID="wechat-disconnect"
            title="Disconnect"
          />
        ) : null}
        {plugins('Turn off in Plugins')}
      </Group>
    </>
  )
}

const styles = StyleSheet.create({
  code: { alignSelf: 'center', backgroundColor: '#fff', borderRadius: 16, padding: 4 },
  login: { gap: 12 }
})
