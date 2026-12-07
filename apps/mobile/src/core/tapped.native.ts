import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'
import { remoteShows } from './notices'
import { notificationTarget, type PushTarget } from './push'

// While the app is open its own notice tells of a message at once, with the
// bot's name and words (notices.ts); the daemon's push for the same chat a
// moment later stays quiet, as does one for the chat on screen.
Notifications.setNotificationHandler({
  handleNotification: async notification => {
    const data = (notification.request.content.data ?? {}) as Record<string, unknown>
    const show = data.local === true || remoteShows(data.section)
    return {
      shouldShowBanner: show,
      shouldShowList: show,
      // Android drops a silent notification into the shade without showing it.
      shouldPlaySound: show && Platform.OS === 'android',
      shouldSetBadge: false
    }
  }
})

/** What the last tapped bot message notification opens, keyed by that notification. */
export function useTappedSection(): (PushTarget & { key: string }) | null {
  const response = Notifications.useLastNotificationResponse()
  const request = response?.notification.request
  const target = notificationTarget(request?.content.data)
  return request && target ? { ...target, key: request.identifier } : null
}

/** Forget a handled tap, so a reload does not open it again. */
export function clearTapped(): void {
  void Notifications.clearLastNotificationResponseAsync().catch(() => undefined)
}
