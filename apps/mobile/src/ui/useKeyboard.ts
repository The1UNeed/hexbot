import { useContext, useEffect, useState } from 'react'
import { Keyboard, type KeyboardEvent, Platform } from 'react-native'
import { useSafeAreaFrame, useSafeAreaInsets } from 'react-native-safe-area-context'

import { useCovered } from './Layer'
import { SystemAvoidsKeyboard } from './Screen'

/**
 * Home and chat both end at the bottom of the window. Shrink the list and
 * its floating controls together, using the keyboard's window coordinates.
 */
export function useDockInsets(gap: number) {
  const frame = useSafeAreaFrame()
  const insets = useSafeAreaInsets()
  const system = useContext(SystemAvoidsKeyboard)
  const covered = useCovered()
  // Chat can open from Search while the keyboard is already up.
  const [keyboard, setKeyboard] = useState(() => Keyboard.metrics?.())

  useEffect(() => {
    const show = (event: KeyboardEvent) => setKeyboard(event.endCoordinates)
    const hide = () => setKeyboard(undefined)
    const listeners = [
      Keyboard.addListener('keyboardDidShow', show),
      Keyboard.addListener('keyboardDidHide', hide)
    ]
    if (Platform.OS === 'ios') {
      // The suggestion bar and keyboard can change height without a new focus.
      listeners.push(
        Keyboard.addListener('keyboardWillChangeFrame', event => {
          Keyboard.scheduleLayoutAnimation(event)
          show(event)
        }),
        Keyboard.addListener('keyboardWillShow', show),
        Keyboard.addListener('keyboardWillHide', hide)
      )
    }
    return () => listeners.forEach(listener => listener.remove())
  }, [])

  const windowBottom = frame.y + frame.height
  if (!keyboard?.height || covered || (Platform.OS === 'ios' && keyboard.screenY >= windowBottom)) {
    return { bottom: Math.max(insets.bottom, gap), keyboardInset: 0 }
  }

  // SwiftUI already resized its columns. Android can also resize the window,
  // so only reserve what still overlaps it. On iOS a zero origin must
  // never lift the whole window. Android's height can omit the system bar.
  const overlap = Math.max(0, windowBottom - keyboard.screenY)
  const inset = Platform.OS === 'ios' ? Math.min(keyboard.height, overlap) : overlap
  return { bottom: gap, keyboardInset: system ? 0 : inset }
}
