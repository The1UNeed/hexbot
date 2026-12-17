import { requireNativeView, requireOptionalNativeModule } from 'expo'
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useState
} from 'react'
import {
  type LayoutChangeEvent,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  type ViewProps
} from 'react-native'
import { ScrollViewMarker } from 'react-native-screens/experimental'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { withAlpha } from './Badge'
import { glassMaterial } from './Glass'
import { SystemAvoidsKeyboard } from './Screen'
import { useTheme } from './theme'

/** Space between floating controls and the first or last line, as the desktop's `gap`. */
export const FLOAT_GAP = 8

/**
 * Keep the transition the same length on tall status bars, short landscape
 * screens and growing composers. Fade gently at both ends of the curve.
 */
const FADE_LENGTH = 36
const FADE: readonly (readonly [number, number])[] = [
  [1, 0],
  [0.98, 25],
  [0.94, 44],
  [0.8, 60],
  [0.5, 74],
  [0.16, 88],
  [0.03, 96],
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
function EdgeFade({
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

  const solid = Math.max(hold, size - FADE_LENGTH)
  return (
    <View
      pointerEvents="none"
      style={[
        styles.fade,
        edge === 'top' ? styles.top : styles.bottom,
        {
          backgroundImage: fadeGradient(color ?? theme.background, edge, (solid / size) * 100),
          height: size
        }
      ]}
    />
  )
}

// Older builds can still run this bundle without the native interaction.
const nativeEdges = glassMaterial === 'liquid' && requireOptionalNativeModule('HexbotScrollEdges')
const Surface = nativeEdges
  ? requireNativeView<ViewProps>('HexbotScrollEdges', 'ScrollSurface')
  : View
const Bar = nativeEdges
  ? requireNativeView<ViewProps & { edge?: 'top' | 'bottom' }>('HexbotScrollEdges', 'ScrollBar')
  : View
const TranscriptEdges = nativeEdges
  ? requireNativeView<ViewProps>('HexbotScrollEdges', 'TranscriptEdges')
  : null

/** The route supplies the buttons. The screen places them over its own list. */
export const PhoneHeader = createContext<{ bar: ReactNode; height: number } | null>(null)

export function useUnderBar() {
  const insets = useSafeAreaInsets()
  const header = useContext(PhoneHeader)
  return useContext(SystemAvoidsKeyboard) ? insets.top : (header?.height ?? 0)
}

/** Keep one scroll view and the controls that shape its edges together. */
export function ScrollSurface({
  children,
  style,
  color
}: Pick<ViewProps, 'children' | 'style'> & { color?: string }) {
  const header = useContext(PhoneHeader)
  return (
    <Surface style={[styles.fill, style]}>
      {header?.bar}
      {children}
      {header ? null : <TopFade color={color} />}
    </Surface>
  )
}

/**
 * Settings and Bots & jobs share a scrolling list of groups. The first group
 * clears the header at rest and the last clears the home indicator.
 */
export function GroupedList({
  children,
  onRefresh,
  refreshing = false,
  testID
}: {
  children: ReactNode
  onRefresh?: () => void
  refreshing?: boolean
  testID: string
}) {
  const top = useUnderBar()
  const { bottom } = useSafeAreaInsets()

  return (
    <SoftEdges>
      <ScrollView
        contentContainerStyle={[
          styles.groups,
          { paddingTop: top + FLOAT_GAP, paddingBottom: Math.max(24, bottom) }
        ]}
        contentInsetAdjustmentBehavior="never"
        refreshControl={
          onRefresh ? (
            <RefreshControl
              onRefresh={onRefresh}
              progressViewOffset={top}
              refreshing={refreshing}
            />
          ) : undefined
        }
        scrollIndicatorInsets={{ bottom, top }}
        testID={testID}
      >
        {children}
      </ScrollView>
    </SoftEdges>
  )
}

/** UIKit draws the edge around the actual controls. Use a single colour fade
 * on other platforms, with Reduce Transparency, or behind plain dock text. */
export function FloatingBar({
  edge,
  size,
  color,
  hold,
  children,
  ...props
}: ViewProps & { edge: 'top' | 'bottom'; size: number; color?: string; hold?: number }) {
  const theme = useTheme()
  const native = nativeEdges && !theme.reduceTransparency && !hold
  return (
    <Bar {...props} edge={native ? edge : undefined} pointerEvents="box-none">
      {native ? null : <EdgeFade color={color} edge={edge} hold={hold} size={size} />}
      {children}
    </Bar>
  )
}

/** SwiftUI already attaches its own bar to the list in a split column. */
export function TopFade({ color }: { color?: string }) {
  const insets = useSafeAreaInsets()
  const system = useContext(SystemAvoidsKeyboard)
  const theme = useTheme()
  if (!system || (glassMaterial === 'liquid' && !theme.reduceTransparency)) return null
  return <EdgeFade color={color} edge="top" size={insets.top + FLOAT_GAP} />
}

/** Set the style on the list itself, including lists hosted in SwiftUI. */
export function SoftEdges({ children, inverted }: { children: ReactElement; inverted?: boolean }) {
  if (Platform.OS !== 'ios') {
    return children
  }

  return (
    <>
      <ScrollViewMarker scrollEdgeEffects={inverted ? HIDDEN : SOFT} style={styles.fill}>
        {children}
      </ScrollViewMarker>
      {/* UIKit's blur covers the whole list under scaleY(-1). Give only the
          effect an upright viewport. The transcript keeps all scrolling. */}
      {inverted && TranscriptEdges ? (
        <TranscriptEdges
          accessibilityElementsHidden
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
        />
      ) : null}
    </>
  )
}

const HIDDEN = { bottom: 'hidden', left: 'hidden', right: 'hidden', top: 'hidden' } as const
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
  groups: { gap: 24, paddingHorizontal: 16 },
  top: { top: 0 }
})
