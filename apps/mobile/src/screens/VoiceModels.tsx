import { useState } from 'react'

import { type VoiceModel, voiceModelText, type VoiceStatus } from '../../../web/src/lib/voice'
import { Button, ChoiceRow, Group, Row, Text } from '../ui'
import { confirm } from '../ui/confirm'
import type { VoiceChange } from './VoiceSettings'

/**
 * The models for the daemon's computer. A downloaded one is a choice, and is
 * deleted from a row of its own: VoiceOver can't reach a button inside a row
 * that is itself one. Downloading one while something else works only
 * downloads it; with nothing that works yet, it is the one Voice uses.
 */
export function VoiceModels({
  change,
  connected,
  status
}: {
  change: VoiceChange
  connected: boolean
  status: VoiceStatus
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (!status.supported)
    return (
      <Text tone="muted">
        {
          "The daemon's computer can't run these models. They need a Mac or 64-bit Linux on an Intel or AMD processor. Choose your own server or a cloud service."
        }
      </Text>
    )

  const run = async (model: VoiceModel, method: string, params: Record<string, unknown>) => {
    setBusy(model.id)
    setError(null)
    setError(await change(method, params))
    setBusy(null)
  }
  const choose = (model: VoiceModel) =>
    void run(model, 'hexbot.voice.setup', { provider: model.id })
  const remove = (model: VoiceModel) => void run(model, 'hexbot.voice.remove', { model: model.id })
  const installed = status.models.filter(model => model.installed)

  return (
    <>
      <Group>
        {status.models.map(model => {
          const text = `${model.description}\n${voiceModelText(model, status)}`
          const download = status.download?.model === model.id ? status.download : null
          const running = Boolean(download && !download.error)

          return model.installed ? (
            <ChoiceRow
              disabled={busy !== null || !connected}
              key={model.id}
              onPress={() => model.id !== status.provider && choose(model)}
              selected={model.id === status.provider}
              subtitle={text}
              testID={`voice-model-${model.id}`}
              title={model.label}
            />
          ) : (
            <Row
              key={model.id}
              subtitle={text}
              subtitleLines={5}
              subtitleTone={download?.error ? 'danger' : undefined}
              testID={`voice-model-${model.id}`}
              title={model.label}
              trailing={
                <Button
                  accessibilityLabel={`${running ? 'Cancel downloading' : 'Download'} ${model.label}`}
                  busy={busy === model.id}
                  disabled={!connected}
                  label={running ? 'Cancel' : download?.error ? 'Try again' : 'Download'}
                  onPress={() =>
                    running
                      ? remove(model)
                      : status.ready
                        ? void run(model, 'hexbot.voice.install', { model: model.id })
                        : choose(model)
                  }
                  size="small"
                  testID={`voice-model-action-${model.id}`}
                  variant="secondary"
                />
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
              onPress={() =>
                confirm(
                  `Delete ${model.label}`,
                  model.id === status.provider
                    ? 'Voice stops working until you download it again or use something else.'
                    : 'You can download it again later.',
                  () => remove(model)
                )
              }
              testID={`voice-model-delete-${model.id}`}
              title={`Delete ${model.label}`}
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}
