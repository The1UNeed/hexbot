import {
  type SoundChoices,
  type SoundKind,
  soundGroups,
  soundId,
  soundKinds,
  soundNames,
  soundWav
} from '@hermes/shared'
import { fromByteArray } from 'base64-js'
import { useAudioPlayer } from 'expo-audio'
import { File, Paths } from 'expo-file-system'
import { useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { phoneSounds, savePhoneSounds } from '../core/push'
import { ChoiceRow, Group, ModalSheet, Row, Text } from '../ui'

export function NotificationSounds() {
  const [choices, setChoices] = useState<SoundChoices>()
  const [draft, setDraft] = useState<{ kind: SoundKind; id: number } | null>(null)
  const [error, setError] = useState('')
  const player = useAudioPlayer(null)
  const preview = useRef(0)
  useEffect(() => {
    void phoneSounds().then(setChoices)
    return () => {
      preview.current++
    }
  }, [])

  const close = () => {
    preview.current++
    player.pause()
    setDraft(null)
    setError('')
  }

  const hear = async (kind: SoundKind, id: number) => {
    const current = ++preview.current
    player.pause()
    if (!id) return
    const bytes = soundWav(kind, id)
    if (Platform.OS === 'web') {
      player.replace('data:audio/wav;base64,' + fromByteArray(bytes))
    } else {
      const file = new File(Paths.cache, soundId(kind, id) + '.wav')
      await file.write(bytes)
      if (preview.current !== current) return
      player.replace(file.uri)
    }
    player.play()
  }

  if (!choices) return null
  return (
    <>
      <Group title="Sounds on this phone">
        {soundKinds.map(kind => (
          <Row
            chevron
            key={kind}
            meta={soundNames(kind)[choices[kind]]}
            onPress={() => setDraft({ kind, id: choices[kind] })}
            testID={`notification-sound-${kind}`}
            title={soundGroups[kind]}
          />
        ))}
      </Group>
      {draft ? (
        <ModalSheet
          visible
          title={soundGroups[draft.kind]}
          testID="notification-sounds"
          onClose={close}
          action={{
            label: 'Save',
            onPress: async () => {
              const next = { ...choices, [draft.kind]: draft.id }
              try {
                await savePhoneSounds(next)
                setChoices(next)
                close()
              } catch {
                setError('Could not save this sound. Try again.')
              }
            }
          }}
        >
          {error ? <Text tone="danger">{error}</Text> : null}
          <Group title="Choose a sound to hear it">
            {soundNames(draft.kind).map((name, id) => (
              <ChoiceRow
                key={name}
                testID={`notification-choice-${id}`}
                title={name}
                selected={draft.id === id}
                onPress={() => {
                  setError('')
                  setDraft({ kind: draft.kind, id })
                  void hear(draft.kind, id).catch(() => setError('Could not play this sound.'))
                }}
              />
            ))}
          </Group>
        </ModalSheet>
      ) : null}
    </>
  )
}
