import { type ReactElement, useCallback, useContext, useState } from 'react'
import { type LayoutChangeEvent, Platform, StyleSheet, View } from 'react-native'
import { ScrollViewMarker } from 'react-native-screens/experimental'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { withAlpha } from './Badge'
import { SystemAvoidsKeyboard } from './Screen'
import { useTheme } from './theme'

/** Space between floating controls and the first or last line, as the desktop's `gap`. */
export const FLOAT_GAP = 8

/**
 * How much of the screen's colour lies over the content, from the screen's
 * edge to where the content is whole: it holds across the controls, so text
 * never fights with the glass, and gives way over the last stretch.
 */
const FADE: readonly (readonly [number, number])[] = [
  [1, 0],
  [0.92, 50],
  [0.6, 78],
  [0, 100]
]

/**
 * Where content meets floating glass it fades out instead of stopping at a
 * line, as the desktop's `.hex-fade-mask`: whole where the controls end and
 * gone at the screen's edge. A mask is not available here, so the screen's
 * own colour is laid over the content; on a solid screen the two look the
 * same.
 */
function fadeGradient(color: string, edge: 'bottom' | 'top', solid = 0) {
  const to = edge === 'top' ? 'to bottom' : 'to top'
  // A solid stretch at the edge pushes the curve into what is left.
  const from = Math.max(0, Math.min(100, solid))
  const stops = FADE.map(
    ([alpha, at]) => `${withAlpha(color, alpha)} ${Math.round(from + (at * (100 - from)) / 100)}%`
  ).join(', ')

  return `linear-gradient(${to}, ${stops})`
}

/**
 * The fade under floating controls: `size` is how far from the edge content
 * is whole again, usually the controls' height plus `FLOAT_GAP`. It takes no
 * touches, so the content under it still scrolls.
 */
export function EdgeFade({
  color,
  edge,
  hold = 0,
  size
}: {
  edge: 'bottom' | 'top'
  size: number
  /** The screen's colour, when it is not `background`, such as `grouped`. */
  color?: string
  /**
   * How far from the edge the content is gone entirely, for plain text among
   * the controls, as the desktop's `hold`: words never sit on words.
   */
  hold?: number
}) {
  const theme = useTheme()

  if (size <= 0) {
    return null
  }

  return (
    <View
      pointerEvents="none"
      style={[
        styles.fade,
        edge === 'top' ? styles.top : styles.bottom,
        {
          backgroundImage: fadeGradient(color ?? theme.background, edge, (hold / size) * 100),
          height: size
        }
      ]}
    />
  )
}

/**
 * How far the system's own bar reaches over the screen. Only iOS runs a
 * screen under it, in a SwiftUI column; elsewhere a screen with a bar starts
 * below it, so nothing lies under it.
 */
export function useUnderBar() {
  const insets = useSafeAreaInsets()
  return useContext(SystemAvoidsKeyboard) ? insets.top : 0
}

/**
 * The fade under the system's own bar, for a screen whose content scrolls
 * under it: the bar's buttons are glass, and the content is gone before it
 * reaches the screen's top edge.
 */
export function TopFade({ color }: { color?: string }) {
  const top = useUnderBar()

  return <EdgeFade color={color} edge="top" size={top ? top + FLOAT_GAP : 0} />
}

/**
 * Wraps a screen's one scroll view so that, under the system's own bar on
 * iOS 26, the bar's edge is soft like Liquid Glass and never a hard line.
 * UIKit finds the scroll view under its bar by itself and draws a hard edge
 * there; SwiftUI's modifier for it does not reach a React Native scroll view.
 */
export function SoftEdges({ children }: { children: ReactElement }) {
  if (Platform.OS !== 'ios') {
    return children
  }

  return (
    <ScrollViewMarker scrollEdgeEffects={SOFT} style={styles.fill}>
      {children}
    </ScrollViewMarker>
  )
}

const SOFT = { bottom: 'soft', left: 'soft', right: 'soft', top: 'soft' } as const

/** The height of a floating bar, for padding the content that runs under it. */
export function useFloatHeight(): [number, (event: LayoutChangeEvent) => void] {
  const [height, setHeight] = useState(0)
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height)
    setHeight(current => (current === next ? current : next))
  }, [])

  return [height, onLayout]
}

const styles = StyleSheet.create({
  bottom: { bottom: 0 },
  fade: { left: 0, position: 'absolute', right: 0 },
  fill: { flex: 1 },
  top: { top: 0 }
})
