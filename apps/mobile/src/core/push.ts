import Constants from 'expo-constants'
import * as Notifications from 'expo-notifications'
import { Linking, Platform } from 'react-native'
import { noticeShown, type Notice } from './notices'
import type { Rpc } from './types'

/**
 * Lets the daemon wake this phone when a bot's heartbeat posts in its chat, or
 * a reply in a bot's chat is still unread a while after it finished.
 * The push goes through Hex Connect and carries no message text, only the
 * chat to open. Skipped without an EAS project, where Expo cannot issue a
 * token, and when the user says no.
 */
/** The Android channel bot messages use; Connect names it in each push. Kept from check-ins. */
export const CHANNEL = 'checkins'
/** The last token acknowledged by each daemon device, including token rotations. */
const registered = new Map<string, { token: string; at: number }>()
let cached: { project: string; token: string; at: number } | undefined
const REFRESH_MS = 60 * 60_000
/** Expo issues push tokens only to a build with an EAS project, and only on a phone. */
function pushProject(): string | undefined {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return undefined
  return Constants.easConfig?.projectId ??
    (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId
}
export async function registerPush(rpc: Rpc, device = ''): Promise<void> {
  const projectId = pushProject()
  if (!projectId) return
  // Android 13 asks for permission only once a channel exists, and pushes name it.
  if (Platform.OS === 'android')
    await Notifications.setNotificationChannelAsync(CHANNEL, {
      name: 'Bot messages',
      importance: Notifications.AndroidImportance.HIGH
    })
  let { status } = await Notifications.getPermissionsAsync()
  if (status === 'undetermined') status = (await Notifications.requestPermissionsAsync()).status
  if (status !== 'granted') return
  // Getting an Expo token is a network request. Reuse it across short drops
  // and failed daemon registrations. Expo handles native token rotation.
  if (cached?.project !== projectId || Date.now() - cached.at >= REFRESH_MS) {
    const { data } = await Notifications.getExpoPushTokenAsync({ projectId })
    cached = { project: projectId, token: data, at: Date.now() }
  }
  const token = cached.token
  const previous = registered.get(device)
  if (previous?.token === token && Date.now() - previous.at < REFRESH_MS) return
  try {
    await rpc('hexbot.devices.set_push', { token, platform: Platform.OS })
    registered.set(device, { token, at: Date.now() })
  } catch (error) {
    // A daemon from before phone pushes has no such method; there is nothing to register with.
    if (!/unknown method|method not found/i.test(String((error as Error)?.message ?? error)))
      throw error
  }
}

/** Start as soon as the daemon is reachable. A slow history load or a failed
 * token lookup must not leave this phone without alerts for the whole session. */
export function watchPush(rpc: Rpc, device: string): () => void {
  if (!pushProject()) return () => {}
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const register = (attempt = 0) => {
    const current: Rpc = (method, params) =>
      stopped ? Promise.reject(new Error('Connection changed')) : rpc(method, params)
    void registerPush(current, device).catch(() => {
      if (stopped) return
      timer = setTimeout(() => register(attempt + 1), Math.min(300_000, 5000 * 2 ** attempt))
    })
  }
  register()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/**
 * What a tapped notification opens: a bot's chat (`section`), or a room for
 * one shown while the app was open, on the saved daemon this phone is `device` of.
 */
export interface PushTarget {
  section: string
  room?: string
  device: string | null
}
export function notificationTarget(data: unknown): PushTarget | null {
  const { section, room, device } = (data ?? {}) as {
    section?: unknown
    room?: unknown
    device?: unknown
  }
  const named = (value: unknown) => (typeof value === 'string' && value ? value : null)
  if (!named(section) && !named(room)) return null
  return {
    section: named(section) ?? '',
    ...(named(room) && { room: named(room)! }),
    device: named(device)
  }
}

/**
 * Shows a notice now, while the app is open (notices.ts). It stays on the
 * phone: the system shows it, nothing sends it anywhere.
 */
export async function presentNotice(notice: Notice, device: string | null): Promise<void> {
  if (!pushProject()) return
  const { status } = await Notifications.getPermissionsAsync()
  if (status !== 'granted') return
  await Notifications.scheduleNotificationAsync({
    content: {
      title: notice.title,
      body: notice.body,
      data: {
        ...(notice.section && { section: notice.section }),
        ...(notice.room && { room: notice.room }),
        ...(device && { device }),
        local: true
      }
    },
    // Android takes the channel from the trigger; iOS shows it now either way.
    trigger: Platform.OS === 'android' ? { channelId: CHANNEL } : null
  })
  // A failed local notification must leave the daemon's push free to show.
  if (notice.section) noticeShown(notice.section)
}

/** The number on the app's icon: everything unread on the daemon in use. */
export function setAppBadge(count: number): void {
  if (!pushProject()) return
  void Notifications.setBadgeCountAsync(Math.max(0, count)).catch(() => undefined)
}

/**
 * Whether this phone shows Hexbot's notifications: the system's answer, or
 * `unavailable` on the web and in a build that cannot take pushes. `canAsk`
 * is false once the system no longer shows its prompt; only its Settings can
 * turn them on then.
 */
export type PushPermission = 'denied' | 'granted' | 'unavailable' | 'undetermined'
export async function pushPermission(): Promise<{ status: PushPermission; canAsk: boolean }> {
  if (!pushProject()) return { status: 'unavailable', canAsk: false }
  const { status, canAskAgain } = await Notifications.getPermissionsAsync()
  return { status: status as PushPermission, canAsk: canAskAgain !== false }
}

/**
 * Turns notifications on for this phone: the system's prompt while it still
 * shows one, else its Settings for Hexbot. Granted, the daemon learns this
 * phone's token.
 */
export async function allowPush(rpc: Rpc, device = ''): Promise<PushPermission> {
  const { status, canAsk } = await pushPermission()
  if (status === 'unavailable' || status === 'granted') {
    if (status === 'granted') await registerPush(rpc, device)
    return status
  }
  if (!canAsk) {
    await Linking.openSettings()
    return status
  }
  const asked = (await Notifications.requestPermissionsAsync()).status as PushPermission
  if (asked === 'granted') await registerPush(rpc, device)
  return asked
}

/** One notification on this phone now, to show they work. */
export async function testNotification(): Promise<void> {
  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Notifications are on',
      body: 'You will see one like this when a bot replies or needs you.'
    },
    trigger: null
  })
}
