import { useState } from 'react'

import {
  DAEMON_CHANGED,
  voiceBuild,
  voiceDeleteText,
  type VoiceModel,
  voiceModelText,
  type VoiceStatus
} from '../../../web/src/lib/voice'
import { Button, ChoiceRow, Group, Row, Text } from '../ui'
import { confirm } from '../ui/confirm'
import type { VoiceChange } from './VoiceSettings'

/**
 * The models for the daemon's computer in one runtime. A downloaded one is a choice, and is
 * deleted from a row of its own: VoiceOver can't reach a button inside a row
 * that is itself one. Downloading one while something else works only
 * downloads it; with nothing that works yet, it is the one Voice uses.
 */
export function VoiceModels({
  change,
  connected,
  runtime,
  sameSession,
  status
}: {
  change: VoiceChange
  connected: boolean
  runtime: string
  /** Whether the daemon is still the one selected when a question opened. */
  sameSession: () => () => boolean
  status: VoiceStatus
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (!status.supported)
    return (
      <Text tone="muted">
        {
          "The daemon's computer can't run these models. They need a Mac or 64-bit Linux. Choose your own server or a cloud service."
        }
      </Text>
    )

  const run = async (model: VoiceModel, method: string, params: Record<string, unknown>) => {
    setBusy(model.id)
    setError(null)
    setError(await change(method, params))
    setBusy(null)
  }
  // A daemon from before runtimes takes no runtime.
  const sent = status.runtimes ? { runtime } : {}
  const inUse = (model: VoiceModel) =>
    model.id === status.provider && (status.runtime ?? 'onnx') === runtime
  const choose = (model: VoiceModel) =>
    void run(model, 'hexbot.voice.setup', { provider: model.id, ...sent })
  const remove = (model: VoiceModel) =>
    void run(model, 'hexbot.voice.remove', { model: model.id, ...sent })
  const models = status.models.filter(model => voiceBuild(model, runtime))
  const installed = models.filter(model => voiceBuild(model, runtime)!.installed)

  return (
    <>
      <Group>
        {models.map(model => {
          const build = voiceBuild(model, runtime)!
          const text = `${model.description}\n${voiceModelText(model, status, runtime)}`
          const download =
            status.download?.model === model.id && (status.download.runtime ?? 'onnx') === runtime
              ? status.download
              : null
          const running = Boolean(download && !download.error)

          return build.installed ? (
            <ChoiceRow
              disabled={busy !== null || !connected || Boolean(build.reason)}
              key={model.id}
              onPress={() => !inUse(model) && choose(model)}
              selected={inUse(model)}
              subtitle={text}
              testID={`voice-model-${model.id}`}
              title={model.label}
            />
          ) : (
            <Row
              key={model.id}
              subtitle={text}
              subtitleLines={5}
              subtitleTone={download?.error || build.reason ? 'danger' : undefined}
              testID={`voice-model-${model.id}`}
              title={model.label}
              trailing={
                build.reason ? undefined : (
                  <Button
                    accessibilityLabel={`${running ? 'Cancel downloading' : 'Download'} ${model.label}`}
                    busy={busy === model.id}
                    disabled={!connected}
                    label={running ? 'Cancel' : download?.error ? 'Try again' : 'Download'}
                    onPress={() =>
                      running
                        ? remove(model)
                        : status.ready
                          ? void run(model, 'hexbot.voice.install', { model: model.id, ...sent })
                          : choose(model)
                    }
                    size="small"
                    testID={`voice-model-action-${model.id}`}
                    variant="secondary"
                  />
                )
              }
            />
          )
        })}
      </Group>
      {error ? (
        <Text accessibilityRole="alert" tone="danger" variant="footnote">
          {error}
        </Text>
      ) : null}
      {installed.length ? (
        <Group>
          {installed.map(model => (
            <Row
              destructive
              disabled={busy !== null || !connected}
              key={model.id}
              onPress={() => {
                const here = sameSession()
                confirm(
                  `Delete ${model.label}`,
                  voiceDeleteText(model, runtime, inUse(model)),
                  () => (here() ? remove(model) : setError(DAEMON_CHANGED))
                )
              }}
              testID={`voice-model-delete-${model.id}`}
              title={`Delete ${model.label}`}
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}
