import * as Notifications from 'expo-notifications'
import { remoteShows } from './notices'
import { notificationTarget, phoneSounds, type PushTarget } from './push'

// Retry saved sound choices even if the selected daemon never connects.
void phoneSounds()

// While the app is open its own notice tells of a message at once, with the
// bot's name and words (notices.ts); the daemon's push for the same chat a
// moment later stays quiet, as does one for the chat or room on screen. A push with
// no words only sets the number on the icon, which the open app keeps itself.
Notifications.setNotificationHandler({
  handleNotification: async notification => {
    const { body, data: raw, title } = notification.request.content
    const data = (raw ?? {}) as Record<string, unknown>
    const show = Boolean(title || body) && (data.local === true || remoteShows(data))
    return {
      shouldShowBanner: show,
      shouldShowList: show,
      // Android drops a silent notification into the shade without showing it.
      shouldPlaySound: show,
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
