import { useCallback, useEffect, useRef, useState } from 'react'
import { Linking, StyleSheet, View } from 'react-native'

import {
  VOICE_KINDS,
  VOICE_TIMEOUT_MS,
  voiceAddressNote,
  type VoiceField,
  type VoiceKind,
  voiceKind,
  voiceMissing,
  type VoiceProvider,
  voiceServiceNote,
  type VoiceStatus,
  voiceSummary
} from '../../../web/src/lib/voice'
import type { Rpc } from '../core/types'
import { Button, Field, Group, Row, Segmented, Text } from '../ui'
import { confirm } from '../ui/confirm'
import { VoiceModels } from './VoiceModels'

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** A change to Voice: what it answers with is the page's new status. */
export type VoiceChange = (
  method: string,
  params?: Record<string, unknown>
) => Promise<string | null>

/** A server's or service's fields, and the button that tries and uses them. */
function ProviderForm({
  change,
  connected,
  inUse,
  provider
}: {
  change: VoiceChange
  connected: boolean
  inUse: boolean
  provider: VoiceProvider
}) {
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const server = provider.fields.length > 1
  const value = (field: VoiceField) => typed[field.key] ?? field.value ?? ''
  const changed = Object.values(typed).some(text => text.trim())
  const missing = provider.fields.some(
    field => !field.optional && !value(field).trim() && !(field.secret && field.set)
  )

  const hint = (field: VoiceField, at: number) => {
    if (field.secret)
      return [
        server ? null : voiceServiceNote(provider.id),
        field.set ? 'Leave empty to keep the saved key.' : null
      ]
        .filter(Boolean)
        .join(' ')
    if (at) return "The speech model's name on that server."
    const key = provider.fields.find(item => item.secret)
    return (
      voiceAddressNote(value(field), field.value ?? '', Boolean(key?.set && !value(key))) ??
      "As the daemon's computer reaches it, up to /v1."
    )
  }

  const use = async () => {
    setBusy(true)
    setError(null)
    const failed = await change('hexbot.voice.setup', {
      provider: provider.id,
      values: Object.fromEntries(provider.fields.map(field => [field.key, value(field)]))
    })
    setBusy(false)
    setError(failed)
    // What was typed stays until it works.
    if (!failed) setTyped({})
  }

  const fields = provider.fields.map((field, at) => (
    <Field
      autoCapitalize="none"
      autoComplete="off"
      autoCorrect={false}
      editable={!busy}
      hint={hint(field, at) || undefined}
      key={field.key}
      keyboardType={field.secret || at ? 'default' : 'url'}
      label={`${server ? field.label : `${provider.label} ${field.label}`}${field.optional ? ' (optional)' : ''}`}
      onChangeText={text => setTyped(all => ({ ...all, [field.key]: text }))}
      // A field has no fill here, so an empty one needs words to be seen.
      placeholder={
        field.secret
          ? field.set
            ? `Saved ${field.hint ?? ''}`.trim()
            : 'Paste the key'
          : at
            ? 'Model name'
            : 'http://127.0.0.1:11434/v1'
      }
      secureTextEntry={field.secret}
      testID={`voice-field-${field.key}`}
      value={value(field)}
    />
  ))

  return (
    <View style={server && styles.form}>
      {/* A service's key is already in its list's card. */}
      {server ? <Group>{fields}</Group> : fields}
      <View style={[styles.form, !server && styles.actions]}>
        {error ? (
          <Text accessibilityRole="alert" tone="danger" variant="footnote">
            {error}
          </Text>
        ) : null}
        <Button
          busy={busy}
          disabled={!connected || missing || (inUse && !changed)}
          label={
            inUse
              ? server
                ? 'Save changes'
                : 'Save new key'
              : server
                ? 'Use this server'
                : `Use ${provider.label}`
          }
          onPress={() => void use()}
          testID={`voice-use-${provider.id}`}
          wide
        />
        <Text align="center" tone="muted" variant="footnote">
          {`Hexbot sends ${server ? 'it' : provider.label} one second of sound first.`}
        </Text>
        {provider.keys_url ? (
          <Button
            label={`Get a key from ${provider.label}`}
            onPress={() => void Linking.openURL(provider.keys_url!)}
            testID={`voice-get-key-${provider.id}`}
            variant="plain"
            wide
          />
        ) : null}
      </View>
    </View>
  )
}

/**
 * Settings, Voice, as on the web: what is in use and where recordings go,
 * then what else there is. Looking around changes nothing.
 */
export function VoiceSettings({
  changes,
  connected,
  rpc
}: {
  /** Counts `hexbot.voice.changed`: Voice changed here or on another device. */
  changes: number
  connected: boolean
  rpc: Rpc
}) {
  const [status, setStatus] = useState<VoiceStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<VoiceKind | null>(null)
  const [opened, setOpened] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  // Only the newest read or change may say what the status is.
  const latest = useRef(0)
  const downloading = Boolean(status?.download && !status.download.error)

  const read = useCallback(async () => {
    const mine = ++latest.current
    try {
      const next = await rpc<VoiceStatus>('hexbot.voice.status')
      if (mine === latest.current) {
        setStatus(next)
        setError(null)
      }
    } catch (cause) {
      if (mine === latest.current) setError(errorText(cause))
    }
  }, [rpc])

  useEffect(() => {
    if (connected) void read()
  }, [changes, connected, read])
  useEffect(
    () => () => {
      latest.current++
    },
    []
  )
  // A read that fails is followed by another: the download goes on without it.
  useEffect(() => {
    if (!downloading || !connected) return
    const timer = setInterval(() => void read(), 1500)
    return () => clearInterval(timer)
  }, [connected, downloading, read])
  // A result is about the provider it tested.
  const provider = status?.provider
  useEffect(() => setResult(null), [provider])

  const change: VoiceChange = async (method, params = {}) => {
    try {
      const next = await rpc<VoiceStatus>(method, params, VOICE_TIMEOUT_MS)
      latest.current++
      setStatus(next)
      return null
    } catch (cause) {
      return errorText(cause)
    }
  }

  if (!status)
    return error ? (
      <Text accessibilityRole="alert" tone="danger">
        {voiceMissing(new Error(error))
          ? 'This daemon is older than this app. Update it on that computer.'
          : error}
      </Text>
    ) : (
      <Text tone="muted">Loading Voice</Text>
    )

  const { detail, title } = voiceSummary(status)
  const kind = picked ?? voiceKind(status)
  const open = opened ?? status.provider

  const test = async () => {
    setTesting(true)
    setResult(null)
    try {
      await rpc('hexbot.voice.test', {}, VOICE_TIMEOUT_MS)
      setResult({ ok: true, text: `${title} works.` })
    } catch (cause) {
      setResult({ ok: false, text: errorText(cause) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <>
      <Group>
        <Row subtitle={detail} subtitleLines={4} testID="voice-in-use" title={title} />
        {status.ready ? (
          <Row
            disabled={testing || !connected}
            onPress={() => void test()}
            subtitle={result?.text}
            subtitleLines={4}
            subtitleTone={result && !result.ok ? 'danger' : undefined}
            testID="voice-test"
            title={testing ? 'Testing' : 'Test'}
          />
        ) : null}
        {status.provider ? (
          <Row
            destructive
            disabled={!connected}
            onPress={() =>
              confirm(
                'Turn off',
                'This removes its keys and server. Downloaded models stay.',
                () =>
                  void change('hexbot.voice.clear').then(
                    failed => failed && setResult({ ok: false, text: failed })
                  )
              )
            }
            subtitle={!status.ready && result ? result.text : undefined}
            subtitleTone="danger"
            testID="voice-turn-off"
            title="Turn off"
          />
        ) : null}
      </Group>
      <View style={styles.section}>
        <Text accessibilityRole="header" variant="headline">
          Where your words become text
        </Text>
        <Segmented
          onChange={setPicked}
          options={VOICE_KINDS.map(item => ({ key: item.id, label: item.label }))}
          selected={kind}
          testID="voice-kind"
        />
        <Text tone="muted" variant="footnote">
          {VOICE_KINDS.find(item => item.id === kind)?.about}
        </Text>
        {kind === 'local' ? (
          <VoiceModels change={change} connected={connected} status={status} />
        ) : null}
        {kind === 'server' ? (
          <ProviderForm
            change={change}
            connected={connected}
            inUse={status.provider === status.server.id}
            provider={status.server}
          />
        ) : null}
        {kind === 'cloud' ? (
          <Group>
            {status.services.map(item => {
              const inUse = item.id === status.provider
              const expanded = item.id === open
              return (
                <View key={item.id}>
                  <Row
                    expanded={expanded}
                    meta={inUse ? 'In use' : item.configured ? 'Key saved' : undefined}
                    // None open is '', which no service is called.
                    onPress={() => setOpened(expanded ? '' : item.id)}
                    subtitle={item.model}
                    testID={`voice-service-${item.id}`}
                    title={item.label}
                  />
                  {expanded ? (
                    <ProviderForm
                      change={change}
                      connected={connected}
                      inUse={inUse}
                      provider={item}
                    />
                  ) : null}
                </View>
              )
            })}
          </Group>
        ) : null}
      </View>
    </>
  )
}

const styles = StyleSheet.create({
  actions: { paddingBottom: 16, paddingHorizontal: 16, paddingTop: 4 },
  form: { gap: 12 },
  section: { gap: 12 }
})
