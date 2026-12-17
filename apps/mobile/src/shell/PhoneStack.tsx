import { router, Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { StyleSheet } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { FLOAT_GAP, FloatingBar, HIT, PhoneHeader, TopBar, useFloatHeight, useTheme } from '../ui'

/**
 * The app as one stack: the chat list draws its own header and dock, and a
 * chat, Settings or Bots & jobs push over it. Every screen draws Hexbot's own
 * top bar (`Pushed`), never the system's, so the phone looks like the desktop
 * (`DESIGN.md`, "One component set"). Used on Android, and on iOS wherever the
 * list and the chat do not fit side by side.
 */
export function PhoneStack() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" options={{ title: 'Chats' }} />
      <Stack.Screen name="settings" options={{ title: 'Settings' }} />
      <Stack.Screen name="bots" options={{ title: 'Bots & jobs' }} />
      <Stack.Screen name="chat" />
    </Stack>
  )
}

/** A screen pushed under Hexbot's top bar with its back button. */
export function Pushed({
  background = 'background',
  center,
  children,
  testID,
  title,
  trailing
}: {
  title?: string
  center?: ReactNode
  trailing?: ReactNode
  background?: 'background' | 'grouped'
  testID: string
  children: ReactNode
}) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [measured, onLayout] = useFloatHeight()
  const height = measured || insets.top + HIT + 12
  const bar = (
    <FloatingBar
      color={theme[background]}
      edge="top"
      onLayout={onLayout}
      size={height + FLOAT_GAP}
      style={[styles.header, { paddingTop: insets.top }]}
    >
      <TopBar
        center={center}
        onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        testID={testID}
        title={title}
        trailing={trailing}
      />
    </FloatingBar>
  )
  return <PhoneHeader.Provider value={{ bar, height }}>{children}</PhoneHeader.Provider>
}

const styles = StyleSheet.create({
  header: { left: 0, position: 'absolute', right: 0, top: 0, zIndex: 1 }
})
