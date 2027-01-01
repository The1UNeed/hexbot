import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Button, IconButton } from './Button'
import type { SheetAction } from './Sheet'
import { Text } from './Text'
import { HIT, useTheme } from './theme'

/** How much of the layer below stays visible above a card, under the status bar. */
export const PEEK = 64
const native = Platform.OS !== 'web'

let reduceMotion = false
void AccessibilityInfo.isReduceMotionEnabled?.()
  .then(value => {
    reduceMotion = value
  })
  .catch(() => {})
AccessibilityInfo.addEventListener?.('reduceMotionChanged', value => {
  reduceMotion = value
})

export const prefersReducedMotion = () =>
  Platform.OS === 'web'
    ? globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    : reduceMotion

export const duration = (ms: number) => (prefersReducedMotion() ? 0 : ms)

const CoverContext = createContext<((delta: number) => void) | null>(null)
const CoveredContext = createContext(false)

/**
 * Counts a card or sheet while it is open. The screens under it then hold
 * still when it brings up the keyboard, instead of rising beside it.
 */
export function useCover(visible: boolean) {
  const change = useContext(CoverContext)

  useEffect(() => {
    if (!visible || !change) return
    change(1)
    return () => change(-1)
  }, [change, visible])
}

/** A card or sheet is open over the screens. */
export const useCovered = () => useContext(CoveredContext)

/**
 * Wraps the whole app. It counts open cards and sheets so the screens under
 * them can hold still; the app itself never moves or shrinks behind a card.
 */
export function LayerRoot({ children }: { children: ReactNode }) {
  const [covers, setCovers] = useState(0)
  const cover = useCallback((delta: number) => setCovers(value => Math.max(0, value + delta)), [])

  return (
    <CoverContext.Provider value={cover}>
      <CoveredContext.Provider value={covers > 0}>{children}</CoveredContext.Provider>
    </CoverContext.Provider>
  )
}

export interface LayerProps {
  visible: boolean
  onClose: () => void
  title: string
  /** A file tapped in chat lands on the sheet's title. */
  titleOrigin?: { x: number; y: number }
  testID: string
  children: ReactNode
  /** The confirming action at the top right, such as Save. */
  action?: SheetAction
  /** Show a back arrow instead of Close; the card stays open. */
  onBack?: () => void
  /** Something under the title that stays put, such as a search field. */
  header?: ReactNode
  /** Turn off for bodies that scroll themselves. */
  scroll?: boolean
  /** A short card for quick choices; still leaves the screen above it visible. */
  compact?: boolean
}

/**
 * A front-layer card: it rises over the current screen, takes most of it,
 * and leaves a strip of the screen it came from showing above. Drag the
 * grabber down or tap the strip to close it.
 */
export function Layer({ visible, ...props }: LayerProps) {
  const [mounted, setMounted] = useState(visible)
  const [landing, setLanding] = useState<LayerProps['titleOrigin']>()
  const { height } = useWindowDimensions()
  const offset = useRef(new Animated.Value(height)).current
  const shown = useRef(false)
  // A closing visual loses its title and page as soon as the selection clears.
  // Keep the last visible card until it has moved off screen.
  const lastCard = useRef<typeof props | null>(null)
  useLayoutEffect(() => {
    if (visible) lastCard.current = props
    else if (!mounted) lastCard.current = null
  })
  useCover(visible)

  useEffect(() => {
    if (visible) {
      if (shown.current) return
      if (!mounted) offset.setValue(height)
      setMounted(true)
      const origin = props.titleOrigin
      const enter = duration(240)
      // A keyboard or assistive press may have no tap coordinates.
      if (
        enter &&
        origin &&
        Number.isFinite(origin.x) &&
        Number.isFinite(origin.y) &&
        (origin.x || origin.y)
      ) setLanding(origin)
      shown.current = true
      Animated.timing(offset, {
        duration: enter,
        easing: Easing.out(Easing.cubic),
        toValue: 0,
        useNativeDriver: native
      }).start(() => setLanding(undefined))
    } else if (shown.current) {
      setLanding(undefined)
      shown.current = false
      Animated.timing(offset, {
        duration: duration(180),
        easing: Easing.inOut(Easing.quad),
        toValue: height,
        useNativeDriver: native
      }).start(({ finished }) => {
        // A card reopened mid-exit interrupts this animation and must stay.
        if (finished) setMounted(false)
      })
    }
  }, [height, mounted, offset, visible, props.titleOrigin])

  if (!mounted) {
    return null
  }

  return (
    <Modal
      animationType="none"
      navigationBarTranslucent
      onRequestClose={props.onBack ?? props.onClose}
      statusBarTranslucent
      transparent
      visible
    >
      <LayerCard
        {...(visible ? props : lastCard.current ?? props)}
        titleOrigin={landing}
        offset={offset}
        visible={visible}
      />
    </Modal>
  )
}

function LayerCard({
  action,
  children,
  compact,
  header,
  offset,
  onBack,
  onClose,
  scroll = true,
  testID,
  title,
  titleOrigin,
  visible
}: LayerProps & { offset: Animated.Value }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const { height, width } = useWindowDimensions()
  // On a wide screen the card keeps a readable width; sideways, it clears the side insets.
  const side = Math.max(0, (width - CARD_MAX_WIDTH) / 2)
  const top = compact ? Math.max(insets.top + PEEK, height * 0.38) : insets.top + PEEK
  const lift = (distance: number) =>
    offset.interpolate({
      inputRange: [0, height],
      outputRange: [0, distance],
      extrapolate: 'clamp'
    })
  const close = useRef(onClose)
  close.current = onClose
  const drag = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderMove: (_, g) => offset.setValue(Math.max(0, g.dy)),
      onPanResponderRelease: (_, g) => {
        // A card that stays, such as one whose edit did not save, springs back;
        // one that closes slides away from here instead.
        if (g.dy > 110 || g.vy > 1.2) close.current()
        Animated.spring(offset, { toValue: 0, useNativeDriver: native }).start()
      }
    })
  ).current

  return (
    <View
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
      pointerEvents={visible ? 'auto' : 'none'}
      style={styles.fill}
    >
      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          {
            backgroundColor: 'rgba(0,0,0,0.32)',
            opacity: offset.interpolate({
              extrapolate: 'clamp',
              inputRange: [0, height],
              outputRange: [1, 0]
            })
          }
        ]}
      >
        <Pressable
          accessibilityLabel="Close"
          accessibilityRole="button"
          onPress={onClose}
          style={styles.fill}
          testID={`${testID}-backdrop`}
        />
      </Animated.View>
      <Animated.View
        accessibilityViewIsModal
        style={[
          styles.card,
          {
            backgroundColor: theme.grouped,
            borderColor: theme.chromeBorder,
            left: Math.max(side, insets.left),
            right: Math.max(side, insets.right),
            top,
            transform: [{ translateY: offset }]
          }
        ]}
        testID={testID}
      >
        <View {...drag.panHandlers}>
          <View style={styles.grabberZone}>
            <View style={[styles.grabber, { backgroundColor: theme.faint }]} />
          </View>
          <View style={styles.header}>
            <View style={styles.side}>
              <IconButton
                accessibilityLabel={onBack ? 'Back' : 'Close'}
                icon={onBack ? 'chevron-back' : 'close'}
                iconSize={22}
                onPress={onBack ?? onClose}
                testID={`${testID}-${onBack ? 'back' : 'close'}`}
                variant="glass"
              />
            </View>
            <Text
              accessibilityRole="header"
              align="center"
              numberOfLines={1}
              style={[styles.title, titleOrigin && { opacity: 0 }]}
              variant="headline"
            >
              {title}
            </Text>
            <View style={[styles.side, styles.end]}>
              {action ? (
                <Button
                  busy={action.busy}
                  busyLabel={action.busyLabel}
                  disabled={action.disabled}
                  label={action.label}
                  onPress={action.onPress}
                  style={styles.action}
                  testID={`${testID}-action`}
                />
              ) : null}
            </View>
          </View>
          {header ? <View style={styles.pinned}>{header}</View> : null}
        </View>
        {/* The view measures itself inside the card, so on iOS the card's own top is
            added back; otherwise the keyboard covers the bottom of a card that
            doesn't scroll, such as a file being edited. Android resizes the window. */}
        <KeyboardAvoidingView
          behavior="padding"
          keyboardVerticalOffset={Platform.OS === 'ios' ? top : 0}
          style={styles.fill}
        >
          {scroll ? (
            <ScrollView
              contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
            >
              {children}
            </ScrollView>
          ) : (
            <View style={[styles.fill, { paddingBottom: insets.bottom }]}>{children}</View>
          )}
        </KeyboardAvoidingView>
      </Animated.View>
      {titleOrigin ? (
        <Animated.View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={{
            position: 'absolute',
            elevation: 25,
            alignItems: 'center',
            justifyContent: 'center',
            top: top + 17,
            left: Math.max(side, insets.left) + 116,
            right: Math.max(side, insets.right) + 116,
            height: HIT,
            transform: [
              { translateX: lift(titleOrigin.x - width / 2) },
              { translateY: lift(titleOrigin.y - top - 17 - HIT / 2) }
            ]
          }}
        >
          <Text align="center" numberOfLines={1} variant="headline">
            {title}
          </Text>
        </Animated.View>
      ) : null}
    </View>
  )
}

const CARD_MAX_WIDTH = 640

const styles = StyleSheet.create({
  action: { minHeight: HIT, paddingHorizontal: 18 },
  card: {
    borderTopLeftRadius: 30,
    borderTopRightRadius: 30,
    borderWidth: StyleSheet.hairlineWidth,
    bottom: 0,
    elevation: 24,
    left: 0,
    overflow: 'hidden',
    position: 'absolute',
    right: 0,
    shadowColor: '#000',
    shadowOffset: { height: -6, width: 0 },
    shadowOpacity: 0.18,
    shadowRadius: 24
  },
  content: { paddingHorizontal: 16, paddingTop: 4 },
  end: { justifyContent: 'flex-end' },
  fill: { flex: 1 },
  grabber: { borderRadius: 3, height: 5, opacity: 0.6, width: 38 },
  grabberZone: { alignItems: 'center', paddingBottom: 4, paddingTop: 8 },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    paddingBottom: 8,
    paddingHorizontal: 12
  },
  pinned: { paddingBottom: 12, paddingHorizontal: 16 },
  side: { flexDirection: 'row', minWidth: 96 },
  title: { flex: 1 }
})
