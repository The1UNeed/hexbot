import Constants from 'expo-constants'
import { Platform } from 'react-native'

export function phoneName(): string {
  const name = Constants.deviceName?.trim().slice(0, 80)
  if (name) return name
  if (Platform.OS === 'web') return 'Browser'
  return Platform.OS === 'ios' ? 'Hexbot on iPhone' : 'Hexbot on Android'
}
