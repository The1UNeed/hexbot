import {
  type ComponentRef,
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { Animated, Easing, Platform, StyleSheet, type TextInput, View } from 'react-native'

import { duration, useTheme } from '../ui'
import type { ChatItem } from './types'
type MessageItem = Extract<ChatItem, { kind: 'message' }>

const native = Platform.OS !== 'web'
const ease = () => Easing.bezier(0.2, 0.7, 0.2, 1)

/** Only the geometry survives an answer. The real fields unmount immediately. */
export function CardResult({
  children,
  height,
  kind,
  success = true
}: {
  children: ReactNode
  height: number
  kind: 'choice' | 'connection' | 'vault'
  success?: boolean
}) {
  if (!height || !duration(240)) return children
  return (
    <Fold height={height} kind={kind} success={success}>
      {children}
    </Fold>
  )
}

function Fold({
  children,
  height,
  kind,
  success
}: {
  children: ReactNode
  height: number
  kind: 'choice' | 'connection' | 'vault'
  success: boolean
}) {
  const theme = useTheme()
  const [progress] = useState(() => new Animated.Value(0))
  const [end, setEnd] = useState<number>()
  const [finished, setFinished] = useState(false)
  const seal = kind === 'vault' && success
  useLayoutEffect(() => {
    if (end === undefined || finished) return
    const fold = Animated.timing(progress, {
      duration: duration(240),
      easing: ease(),
      toValue: 1,
      useNativeDriver: false
    })
    fold.start(({ finished }) => {
      if (finished) setFinished(true)
    })
    return () => fold.stop()
  }, [end, finished, progress])
  const width = progress.interpolate({
    inputRange: [0, seal ? 0.48 : 0.78, 1],
    outputRange: seal ? ['0%', '50%', '50%'] : ['0%', '100%', '100%']
  })
  const opacity = progress.interpolate({ inputRange: [0, 0.66, 1], outputRange: [1, 1, 0] })
  return (
    <Animated.View
      style={
        !finished && {
          overflow: 'hidden',
          height:
            end === undefined
              ? height
              : progress.interpolate({
                  inputRange: [0, seal ? 0.48 : 0.01, 1],
                  outputRange: [height, height, end]
                })
        }
      }
    >
      <Animated.View
        onLayout={event => setEnd(event.nativeEvent.layout.height)}
        style={
          !finished &&
          kind === 'choice' && {
            transform: [
              { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-36, 0] }) }
            ]
          }
        }
      >
        {children}
      </Animated.View>
      {!finished && success && kind === 'connection' ? (
        <Animated.View style={{ height: 2, width, backgroundColor: theme.success, opacity }} />
      ) : null}
      {!finished && seal ? (
        <Animated.View
          style={{
            height: 36,
            marginTop: 8,
            flexDirection: 'row',
            justifyContent: 'space-between',
            borderRadius: 8,
            overflow: 'hidden',
            opacity,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.hairline
          }}
        >
          <Animated.View style={{ width, backgroundColor: theme.fill }} />
          <Animated.View style={{ width, backgroundColor: theme.fill }} />
        </Animated.View>
      ) : null}
    </Animated.View>
  )
}

type Point = { x: number; y: number }
export interface Send {
  at: number
  previous?: string
  text: string
  field?: Point
  files: Point[]
}

// Scoped to this composer. Scrolling recycled rows into view never replays a send.
export const SendOrigin = createContext<RefObject<Send | null> | null>(null)
export function useDraftOrigin() {
  const origin = useContext(SendOrigin)
  const field = useRef<ComponentRef<typeof TextInput>>(null)
  const tiles = useRef<(ComponentRef<typeof View> | null)[]>([])
  const capture = (text: string, previous?: string) => {
    if (!origin || !duration(240)) return
    const send: Send = { at: Date.now(), previous, text, files: [] }
    origin.current = send
    if (text)
      field.current?.measureInWindow((x, y) => {
        send.field = { x, y }
      })
    tiles.current.slice(0, 4).forEach((tile, i) =>
      tile?.measureInWindow((x, y) => {
        send.files[i] = { x, y }
      })
    )
  }
  return { field, tiles, capture }
}

export function useSendOrigin(item: MessageItem) {
  const ref = useContext(SendOrigin)
  const [origin] = useState(() => {
    const send = ref?.current
    if (!send || item.role !== 'user' || item.id === send.previous || Date.now() - send.at > 4000)
      return
    if (send.text ? !item.text.startsWith(send.text) : !item.attachments?.length) return
    return send
  })
  useLayoutEffect(() => {
    if (origin && ref?.current === origin) ref.current = null
  }, [origin, ref])
  return origin
}

/** Move the actual row, including a thumbnail that may still be decoding. */
export function Lift({
  from,
  children,
  delay = 0,
  bubble = false
}: {
  from?: Point
  children: ReactNode
  delay?: number
  bubble?: boolean
}) {
  return from ? (
    <Moving from={from} delay={delay} bubble={bubble}>
      {children}
    </Moving>
  ) : (
    children
  )
}

function Moving({
  from,
  children,
  delay,
  bubble
}: {
  from: Point
  children: ReactNode
  delay: number
  bubble: boolean
}) {
  const [position] = useState(() => new Animated.ValueXY())
  const [opacity] = useState(() => new Animated.Value(0))
  const view = useRef<ComponentRef<typeof View>>(null)
  useLayoutEffect(() => {
    let active = true
    view.current?.measureInWindow((x, y) => {
      if (!active) return
      position.setValue({ x: from.x - x, y: from.y - y })
      opacity.setValue(1)
      Animated.timing(position, {
        toValue: { x: 0, y: 0 },
        delay,
        duration: duration(220),
        easing: ease(),
        useNativeDriver: native
      }).start()
    })
    return () => {
      active = false
      position.stopAnimation()
    }
  }, [from, delay, position, opacity])
  return (
    <Animated.View
      ref={view}
      style={{
        maxWidth: bubble ? '82%' : '100%',
        opacity,
        transform: position.getTranslateTransform()
      }}
    >
      {children}
    </Animated.View>
  )
}
