import { useEffect, useRef, useState } from 'react'

import {
  DAEMON_CHANGED,
  VOICE_TIMEOUT_MS,
  voiceInstalled,
  type VoiceStatus,
  voiceSummary
} from '../../../web/src/lib/voice'
import type { Rpc } from '../core/types'
import { Button, Group, Row } from '../ui'
import { confirm } from '../ui/confirm'
import { PluginIcon } from '../ui/PluginIcon'

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Voice in Settings, Plugins, as on the web: the one plugin that is the
 * user's and no bot's, so it has no bots to choose. Installing it brings the
 * microphone beside Send and Settings, Voice; nothing downloads until a
 * model or a service is chosen there. Uninstalling removes its keys,
 * choices, runtimes and models.
 */
export function VoicePlugin({
  changes,
  connected,
  onOpen,
  onShown,
  rpc,
  sameSession
}: {
  /** Counts `hexbot.voice.changed`. */
  changes: number
  connected: boolean
  /** Opens Settings, Voice. */
  onOpen: () => void
  /** What a change answered with, so the microphone follows at once. */
  onShown: (status: VoiceStatus) => void
  rpc: Rpc
  /** Whether the daemon is still the one selected when a question opened. */
  sameSession: () => () => boolean
}) {
  const [status, setStatus] = useState<VoiceStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(0)

  useEffect(() => {
    if (!connected) return
    const mine = ++latest.current
    // A daemon from before Voice shows no card.
    void rpc<VoiceStatus>('hexbot.voice.status').then(
      next => {
        if (mine === latest.current) setStatus(next)
      },
      () => {
        if (mine === latest.current) setStatus(null)
      }
    )
  }, [changes, connected, rpc])

  if (!status) return null

  const installed = voiceInstalled(status)

  const run = async (method: string) => {
    setBusy(true)
    setError(null)
    try {
      // Uninstall waits for a recording, or a model loading, to finish.
      const next = await rpc<VoiceStatus>(method, {}, VOICE_TIMEOUT_MS)
      latest.current++
      setStatus(next)
      onShown(next)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group title="For you" footer="Yours alone. No bot uses it.">
      {installed ? (
        <>
          <Row
            chevron
            leading={<PluginIcon icon="glyph:mic" />}
            onPress={onOpen}
            subtitle={
              status.provider
                ? voiceSummary(status).title
                : 'Installed. Choose where your words become text.'
            }
            testID="plugin-voice"
            title="Voice"
          />
          <Row
            destructive
            disabled={busy || !connected}
            onPress={() => {
              const here = sameSession()
              confirm(
                'Uninstall',
                "The microphone button goes, with Voice's keys, its choices, and every runtime and model it downloaded.",
                () => (here() ? void run('hexbot.voice.uninstall') : setError(DAEMON_CHANGED))
              )
            }}
            subtitle={error}
            subtitleTone="danger"
            testID="plugin-voice-uninstall"
            title="Uninstall Voice"
          />
        </>
      ) : (
        <Row
          leading={<PluginIcon icon="glyph:mic" />}
          subtitle={error ?? 'Speak your messages instead of typing them.'}
          subtitleLines={3}
          subtitleTone={error ? 'danger' : undefined}
          testID="plugin-voice"
          title="Voice"
          trailing={
            <Button
              accessibilityLabel="Install Voice"
              busy={busy}
              disabled={!connected}
              label="Install"
              onPress={() => void run('hexbot.voice.add')}
              size="small"
              testID="plugin-voice-install"
              variant="secondary"
            />
          }
        />
      )}
    </Group>
  )
}
