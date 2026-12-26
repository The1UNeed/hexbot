import { useEffect, useState } from 'react'
import { Platform, StyleSheet, TextInput } from 'react-native'

import { ModalSheet, useTheme } from '../ui'

/**
 * A message on its own, to select any part of it: copy it with the system's
 * menu, or add it to the next message. Only a text field says what is
 * selected. iOS selects in a read-only one; Android needs an editable one,
 * which opens no keyboard and keeps its words.
 */
export function SelectTextSheet({
  onAdd,
  onClose,
  text
}: {
  text: string | null
  /** Adds the selected words to the next message; leave out where you can only read. */
  onAdd?: (words: string) => void
  onClose: () => void
}) {
  const theme = useTheme()
  const [words, setWords] = useState('')

  useEffect(() => setWords(''), [text])

  return (
    <ModalSheet
      action={
        onAdd && {
          disabled: !words.trim(),
          label: 'Add',
          onPress: () => {
            onClose()
            onAdd(words)
          }
        }
      }
      onClose={onClose}
      testID="select-text"
      title="Select text"
      visible={text !== null}
    >
      <TextInput
        caretHidden
        editable={Platform.OS === 'android'}
        multiline
        onSelectionChange={({ nativeEvent: { selection } }) =>
          setWords((text ?? '').slice(selection.start, selection.end))
        }
        scrollEnabled={false}
        showSoftInputOnFocus={false}
        style={[styles.body, { color: theme.text }]}
        testID="select-text-body"
        value={text ?? ''}
      />
    </ModalSheet>
  )
}

const styles = StyleSheet.create({
  body: { fontSize: 17, lineHeight: 23, padding: 0 }
})
