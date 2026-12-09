import { Ionicons } from '@expo/vector-icons'
import { type ComponentProps, createContext, type ReactNode } from 'react'
import { type StyleProp, StyleSheet, View, type ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { withAlpha } from './Badge'
import { radius, useTheme } from './theme'

/** True inside a pane, which already keeps clear of the status bar and home indicator. */
export const InPane = createContext(false)

/** The gap around a pane, as between the desktop's panes and its window. */
export const PANE_GAP = 7

/**
 * A screen's content as one rounded pane floating on the canvas, the way the
 * desktop shows its chat pane. The status bar and home indicator sit on the
 * canvas around it; `bottomGap` shrinks to the plain gap while the keyboard
 * covers the home indicator.
 */
export function Pane({
  children,
  keyboard,
  style,
  testID
}: {
  children: ReactNode
  /** The keyboard is up, so the home indicator is hidden behind it. */
  keyboard?: boolean
  style?: StyleProp<ViewStyle>
  testID?: string
}) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()

  return (
    <View
      style={[
        styles.canvas,
        {
          backgroundColor: theme.canvas,
          paddingBottom: keyboard ? PANE_GAP : Math.max(insets.bottom, PANE_GAP),
          paddingLeft: insets.left + PANE_GAP,
          paddingRight: insets.right + PANE_GAP,
          paddingTop: Math.max(insets.top, PANE_GAP)
        }
      ]}
      testID={testID}
    >
      <View
        style={[
          styles.pane,
          { backgroundColor: theme.background, borderColor: theme.chromeBorder },
          style
        ]}
      >
        <InPane.Provider value>{children}</InPane.Provider>
      </View>
    </View>
  )
}

/** A row's icon on a small rounded chip, as the desktop's settings rows. */
export function IconChip({
  color,
  name
}: {
  name: ComponentProps<typeof Ionicons>['name']
  color?: string
}) {
  const theme = useTheme()

  return (
    <View style={[styles.chip, { backgroundColor: withAlpha(theme.text, 0.06) }]}>
      <Ionicons color={color ?? withAlpha(theme.text, 0.75)} name={name} size={16} />
    </View>
  )
}

const styles = StyleSheet.create({
  canvas: { flex: 1 },
  chip: { alignItems: 'center', borderRadius: 9, height: 28, justifyContent: 'center', width: 28 },
  pane: {
    borderCurve: 'continuous',
    borderRadius: radius.pane,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    overflow: 'hidden'
  }
})
