import {
  JsonRpcGatewayClient,
  type SoundChoices,
  type SoundKind,
  soundChoices,
  soundGroups,
  soundId,
  soundKinds,
  soundNames
} from '@hermes/shared'
import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'
import * as Notifications from 'expo-notifications'
import { gunzipSync } from 'fflate'
import { Linking, Platform } from 'react-native'
import { alerts } from './alerts'
import {
  alreadyDelivered,
  forgetNotice,
  noticeKey,
  noticeShown,
  rememberNotice,
  type Notice
} from './notices'
import { loadDaemons, loadToken } from './storage'
import { openGateway, RevokedError } from './transport'
import type { Rpc } from './types'

/**
 * Lets the daemon wake this phone when a bot's heartbeat posts in its chat, or
 * a reply in a bot's chat is still unread a while after it finished.
 * The push goes through Hex Connect, which reads only the chat to open. An
 * iPhone also gets the bot's name and message, sealed for its key. Skipped without an EAS project, where Expo cannot issue a
 * token, and when the user says no.
 */
/** The Android channel bot messages use; Connect names it in each push. Kept from check-ins. */
export const CHANNEL = 'checkins'
// Activating a second pairing of the same daemon moves the token. Only
// the most recent pairing can safely skip a repeat registration.
let registered: { device: string; token: string; at: number; sounds: SoundChoices } | undefined
const synced = new Map<string, SoundChoices>()
const SOUND_KEY = 'hexbot.notificationSounds'
let choices: Promise<SoundChoices> | undefined
const subscribers = new Map<string, () => void>()

export function phoneSounds(): Promise<SoundChoices> {
  return (choices ??= AsyncStorage.getItem(SOUND_KEY)
    .then(raw => {
      const sounds = soundChoices(raw ? JSON.parse(raw) : null)
      if (raw) void syncOtherDaemons()
      return sounds
    })
    .catch(() => soundChoices()))
}

export async function savePhoneSounds(next: SoundChoices): Promise<void> {
  await AsyncStorage.setItem(SOUND_KEY, JSON.stringify(next))
  choices = Promise.resolve(next)
  subscribers.forEach(register => register())
  void syncOtherDaemons()
}

// Sounds belong to the phone. Update other pairings without changing the
// selected daemon. Retry offline ones, including on the next app start.
let syncing = false
let syncAgain = false
let retry: ReturnType<typeof setTimeout> | undefined
async function syncOtherDaemons(attempt = 0): Promise<void> {
  if (!choices || !pushProject()) return
  if (syncing) {
    syncAgain = true
    return
  }
  clearTimeout(retry)
  syncing = true
  syncAgain = false
  let failed = false
  try {
    // This only updates existing registrations. A phone can save Silent
    // while alerts are disabled, before permission is granted again.
    const sounds = await choices
    if (Platform.OS === 'android')
      await Promise.all(soundKinds.map(kind => delivery(kind, sounds[kind])))
    const daemons = await loadDaemons()
    const results = await Promise.allSettled(daemons.map(async daemon => {
      const device = daemon.deviceId
      if (subscribers.has(device) || synced.get(device) === sounds) return
      const token = await loadToken(daemon.id)
      if (!token) return
      const client = new JsonRpcGatewayClient({ requestTimeoutMs: 15000, inflate: gunzipSync })
      try {
        await openGateway(client, daemon, token)
        if (subscribers.has(device)) return
        // Never send a token here. LAN and Connect may reach the same daemon.
        await client.request('hexbot.devices.set_push_sounds', { sounds })
        synced.set(device, sounds)
      } catch (error) {
        if (!(error instanceof RevokedError) && !unsupportedPush(error)) throw error
      } finally {
        client.close()
      }
    }))
    failed = results.some(result => result.status === 'rejected')
  } catch {
    failed = true
  } finally {
    syncing = false
    if (syncAgain) void syncOtherDaemons()
    else if (failed)
      retry = setTimeout(() => void syncOtherDaemons(attempt + 1), Math.min(300_000, 5000 * 2 ** attempt))
  }
}

// Android fixes a channel's sound at creation. Create only selected channels.
async function delivery(kind: SoundKind, id: number) {
  const channelId = soundId(kind, id)
  const sound = id ? channelId + '.wav' : (false as const)
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(channelId, {
      name: `${soundGroups[kind]} · ${soundNames(kind)[id]}`,
      importance: Notifications.AndroidImportance.HIGH,
      sound: sound || null
    })
  }
  return { sound, trigger: Platform.OS === 'android' ? { channelId } : null }
}

let cached: { project: string; token: string; at: number } | undefined
const REFRESH_MS = 60 * 60_000
/** Expo issues push tokens only to a build with an EAS project, and only on a phone. */
function pushProject(): string | undefined {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return undefined
  return (
    Constants.easConfig?.projectId ??
    (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId
  )
}
function unsupportedPush(error: unknown): boolean {
  return /unknown method|method not found/i.test(String((error as Error)?.message ?? error))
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
  const sounds = await phoneSounds()
  if (
    registered?.device === device &&
    registered.token === token &&
    registered.sounds === sounds &&
    Date.now() - registered.at < REFRESH_MS
  )
    return
  if (Platform.OS === 'android')
    await Promise.all(soundKinds.map(kind => delivery(kind, sounds[kind])))
  // Without a key, alerts say only that a bot wrote.
  const key = await alerts?.publicKey().catch(() => undefined)
  try {
    await rpc('hexbot.devices.set_push', { token, platform: Platform.OS, sounds, ...(key && { key }) })
    registered = { device, token, at: Date.now(), sounds }
    synced.set(device, sounds)
  } catch (error) {
    // A daemon from before phone pushes has no such method; there is nothing to register with.
    if (!unsupportedPush(error)) throw error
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
  subscribers.set(device, register)
  register()
  return () => {
    stopped = true
    clearTimeout(timer)
    if (subscribers.get(device) !== register) return
    subscribers.delete(device)
    // A switch cancels the live retry. Hand an unacknowledged save to
    // the other pairings, even if their current pass already skipped us.
    void choices?.then(sounds => {
      if (!subscribers.has(device) && synced.get(device) !== sounds) void syncOtherDaemons()
    })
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
  const kind = notice.kind ?? 'message'
  const { sound, trigger } = await delivery(kind, (await phoneSounds())[kind])
  const key = noticeKey(device, notice.section ?? notice.room, notice.id)
  if (key && alreadyDelivered(key)) return
  // Reserve the id before yielding to Expo. A replay can arrive while it schedules.
  if (key) rememberNotice(key)
  const { bot, title, body } = notice
  const conversation = notice.section ?? notice.room
  const data = {
    ...(notice.section && { section: notice.section }),
    ...(notice.room && { room: notice.room }),
    ...(device && { device }),
    local: true
  }
  try {
    if (alerts && bot && device && conversation)
      await alerts.present({ bot, title, body, sound: sound || null, conversation, device, data })
    else
      await Notifications.scheduleNotificationAsync({ content: { sound, title, body, data }, trigger })
  } catch (error) {
    // If scheduling failed, the daemon's delayed push can still show.
    if (key) forgetNotice(key)
    throw error
  }
  if (notice.section && kind !== 'ask') noticeShown(notice.section)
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
  const { sound, trigger } = await delivery('message', (await phoneSounds()).message)
  await Notifications.scheduleNotificationAsync({
    content: {
      sound,
      title: 'Notifications are on',
      body: 'You will see one like this when a bot replies or needs you.'
    },
    trigger
  })
}
