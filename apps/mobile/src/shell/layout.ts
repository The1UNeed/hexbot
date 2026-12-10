import { Dimensions, Platform, useWindowDimensions } from 'react-native'

/** The narrowest window that holds the list beside the chat: iPad, iPhone Duo open. */
export const SPLIT_MIN_WIDTH = 700

/**
 * Whether the app shows the list beside the chat. Only there does iOS place
 * the columns (`SplitView.tsx`); everywhere else every screen is Hexbot's own,
 * with its own top bar (`DESIGN.md`, "One component set").
 */
export function useSplitLayout() {
  const { width } = useWindowDimensions()
  return Platform.OS === 'ios' && width >= SPLIT_MIN_WIDTH
}

/** The same, read now: for code outside a render, such as a screen unmounting. */
export const splitNow = () =>
  Platform.OS === 'ios' && Dimensions.get('window').width >= SPLIT_MIN_WIDTH
