import { Ionicons } from '@expo/vector-icons'
import { useRef, useState } from 'react'
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { toolRequest, type ComposerTools } from '../../../web/src/lib/composer-tools'
import type { AttachSource } from '../core/pickFile'
import { Glass, glassMaterial, HIT, type IconName, Text, useTheme } from '../ui'

const choices = (): { source: AttachSource; label: string; icon: IconName }[] => [
  { source: 'library', label: 'Photos and videos', icon: 'images-outline' },
  // Android's camera does one or the other, so it gets a row for each.
  ...(Platform.OS === 'android'
    ? [
        { source: 'camera' as const, label: 'Take photo', icon: 'camera-outline' as const },
        { source: 'video' as const, label: 'Record video', icon: 'videocam-outline' as const }
      ]
    : [{ source: 'camera' as const, label: 'Camera', icon: 'camera-outline' as const }]),
  { source: 'files', label: 'Files', icon: 'document-outline' },
  { source: 'folder', label: 'Share a folder', icon: 'folder-outline' },
  { source: 'device', label: 'Choose a device', icon: 'laptop-outline' },
  { source: 'screenshot', label: 'Screenshot from Photos', icon: 'scan-outline' }
]

/** What the composer's + offers, in a small card above it. */
export function AttachMenu({
  anchor,
  loadTools,
  onInsert,
  onChoose,
  onClose
}: {
  anchor: { x: number; bottom: number } | null
  loadTools?: () => Promise<ComposerTools>
  onInsert: (text: string) => void
  onChoose: (source: AttachSource) => void
  onClose: () => void
}) {
  const theme = useTheme()
  const window = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const material = theme.reduceTransparency ? 'solid' : glassMaterial
  // iOS shows a picker only once this menu has gone, so the choice waits for it.
  const chosen = useRef<AttachSource | null>(null)
  const [last, setLast] = useState(anchor)
  const [kind, setKind] = useState<keyof ComposerTools | null>(null)
  const [items, setItems] = useState<string[] | null>(null)
  const [failed, setFailed] = useState(false)
  const read = useRef(0)
  if (anchor && anchor !== last) {
    setLast(anchor)
    setKind(null)
  }
  const open = async (category: keyof ComposerTools) => {
    if (!loadTools) return
    const version = ++read.current
    setKind(category)
    setItems(null)
    setFailed(false)
    try {
      const result = await loadTools()
      if (read.current === version) setItems(result[category])
    } catch {
      if (read.current === version) setFailed(true)
    }
  }
  const place = anchor ?? last
  if (!place) return null

  const choose = (source: AttachSource) => {
    if (Platform.OS === 'ios') chosen.current = source
    onClose()
    if (Platform.OS !== 'ios') onChoose(source)
  }
  const dismissed = () => {
    const source = chosen.current
    chosen.current = null
    if (source) onChoose(source)
  }

  // The composer stays at the bottom when the window folds or rotates.
  // Keep two rows reachable even if the keyboard was taller before the resize.
  const width = Math.min(260, window.width - insets.left - insets.right - 24)
  const left = Math.min(Math.max(insets.left + 12, place.x), window.width - insets.right - width - 12)
  const available = window.height - insets.top - 8 - 2 * PAD
  const bottom = Math.max(insets.bottom + 8, Math.min(place.bottom + 8, available - 2 * ROW))

  return (
    <Modal
      animationType="fade"
      onDismiss={dismissed}
      onRequestClose={onClose}
      statusBarTranslucent
      transparent
      visible={!!anchor}
    >
      <Pressable
        accessibilityLabel="Close menu"
        onPress={onClose}
        style={StyleSheet.absoluteFill}
        testID="chat-attach-menu-backdrop"
      />
      <View
        accessibilityRole="menu"
        style={[
          styles.menu,
          // Liquid Glass casts its own depth; the other materials need a shadow,
          // and the plain fill a solid base so the chat does not show through.
          material !== 'liquid' && styles.lifted,
          material === 'solid' && { backgroundColor: theme.surface },
          { bottom, left, width }
        ]}
        testID="chat-attach-menu"
      >
        <Glass radius={RADIUS} style={styles.card}>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            style={{ maxHeight: available - bottom }}
          >
            {kind ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setKind(null)}
                  style={styles.row}
                >
                  <Ionicons color={theme.text} name="chevron-back" size={20} />
                  <Text variant="body">{kind === 'skills' ? 'Skills' : 'Plugins'}</Text>
                </Pressable>
                {!items?.length ? (
                  <View style={styles.row}>
                    <Text tone="muted" variant="callout">
                      {failed
                        ? 'Could not load tools'
                        : items
                          ? `No ${kind} on for this bot`
                          : 'Loading…'}
                    </Text>
                  </View>
                ) : null}
                {items?.map(name => (
                  <Pressable
                    accessibilityRole="menuitem"
                    key={name}
                    onPress={() => {
                      onInsert(toolRequest(kind, name))
                      onClose()
                    }}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: theme.fill }
                    ]}
                  >
                    <Text variant="body" numberOfLines={1}>
                      {name}
                    </Text>
                  </Pressable>
                ))}
              </>
            ) : (
              <>
                {choices().map(choice => (
                  <Pressable
                    accessibilityLabel={choice.label}
                    accessibilityRole="menuitem"
                    key={choice.source}
                    onPress={() => choose(choice.source)}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: theme.fill }
                    ]}
                    testID={`chat-attach-${choice.source}`}
                  >
                    <Ionicons color={theme.text} name={choice.icon} size={21} />
                    <Text variant="body">{choice.label}</Text>
                  </Pressable>
                ))}
                {loadTools
                  ? (['skills', 'plugins'] as const).map(category => (
                      <Pressable
                        accessibilityRole="menuitem"
                        key={category}
                        onPress={() => void open(category)}
                        style={({ pressed }) => [
                          styles.row,
                          pressed && { backgroundColor: theme.fill }
                        ]}
                        testID={`chat-attach-${category}`}
                      >
                        <Ionicons
                          color={theme.text}
                          name={
                            category === 'skills' ? 'sparkles-outline' : 'extension-puzzle-outline'
                          }
                          size={21}
                        />
                        <Text variant="body" style={{ flex: 1 }}>
                          {category === 'skills' ? 'Skills' : 'Plugins'}
                        </Text>
                        <Ionicons color={theme.muted} name="chevron-forward" size={16} />
                      </Pressable>
                    ))
                  : null}
              </>
            )}
          </ScrollView>
        </Glass>
      </View>
    </Modal>
  )
}

const RADIUS = 26
const PAD = 6
const ROW = HIT + 4

const styles = StyleSheet.create({
  card: { padding: PAD },
  lifted: {
    elevation: 16,
    shadowColor: '#000',
    shadowOffset: { height: 10, width: 0 },
    shadowOpacity: 0.18,
    shadowRadius: 28
  },
  menu: { borderRadius: RADIUS, position: 'absolute' },
  row: {
    alignItems: 'center',
    borderRadius: RADIUS - 6,
    flexDirection: 'row',
    gap: 12,
    minHeight: ROW,
    paddingHorizontal: 14
  }
})
