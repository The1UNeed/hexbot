import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import * as Crypto from 'expo-crypto'
import { Platform } from 'react-native'
import { bytesToHex } from '@noble/hashes/utils'
import type { ChatFile } from '../../../web/src/lib/recent-files'
import { alerts } from './alerts'
import type { ComputerQuality, ConnectRoute, SavedDaemon } from './types'
const memory = new Map<string, string>()
// The browser preview never writes credentials to localStorage.
const secret = {
  get: (key: string) =>
    Platform.OS === 'web'
      ? Promise.resolve(memory.get(key) ?? null)
      : SecureStore.getItemAsync(key),
  set: (key: string, value: string) =>
    Platform.OS === 'web'
      ? Promise.resolve(memory.set(key, value)).then(() => undefined)
      : SecureStore.setItemAsync(key, value, {
          keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
        }),
  delete: (key: string) =>
    Platform.OS === 'web'
      ? Promise.resolve(memory.delete(key)).then(() => undefined)
      : SecureStore.deleteItemAsync(key)
}
export async function proofKey(): Promise<string> {
  const key = await secret.get('hexbot.proof-key')
  if (key) return key
  const generated = bytesToHex(Crypto.getRandomBytes(32))
  await secret.set('hexbot.proof-key', generated)
  return generated
}
export async function loadDaemons(): Promise<SavedDaemon[]> {
  const data = await AsyncStorage.getItem('hexbot.daemons')
  if (!data) return []
  const parsed: unknown = JSON.parse(data)
  if (!Array.isArray(parsed)) throw new Error('Saved connections could not be read.')
  return parsed.filter(
    (v): v is SavedDaemon =>
      typeof v?.id === 'string' && typeof v?.origin === 'string' && typeof v?.name === 'string'
  )
}
export const loadToken = (id: string) => secret.get(`hexbot.device.${id}`)
/** The faces its bots' alerts show go with a pairing (AlertFaces.tsx). */
const dropFaces = (daemon?: SavedDaemon) =>
  daemon && alerts?.keepFaces(daemon.deviceId, []).catch(() => undefined)
export async function saveDaemon(daemon: SavedDaemon, token: string): Promise<void> {
  await secret.set(`hexbot.device.${daemon.id}`, token)
  const list = await loadDaemons()
  const before = list.find(d => d.id === daemon.id)
  if (before?.deviceId !== daemon.deviceId) await dropFaces(before)
  await AsyncStorage.setItem(
    'hexbot.daemons',
    JSON.stringify([...list.filter(d => d.id !== daemon.id), daemon])
  )
  await AsyncStorage.setItem('hexbot.active', daemon.id)
}
/** Update only this pairing's route. Never replace a token or change the active daemon. */
export async function saveRemote(daemon: SavedDaemon, remote: ConnectRoute | null) {
  const list = await loadDaemons()
  const saved = list.find(d => d.id === daemon.id && d.deviceId === daemon.deviceId)
  if (!saved || saved.kind !== 'local') throw new Error('Pair this phone again first.')
  saved.remote = remote
  await AsyncStorage.setItem('hexbot.daemons', JSON.stringify(list))
  return saved
}
export async function forgetDaemon(id: string): Promise<void> {
  await secret.delete(`hexbot.device.${id}`)
  const list = await loadDaemons()
  await dropFaces(list.find(d => d.id === id))
  await AsyncStorage.setItem('hexbot.daemons', JSON.stringify(list.filter(d => d.id !== id)))
  if ((await AsyncStorage.getItem('hexbot.active')) === id)
    await AsyncStorage.removeItem('hexbot.active')
}
export const activeDaemonId = () => AsyncStorage.getItem('hexbot.active')
export const selectDaemon = (id: string) => AsyncStorage.setItem('hexbot.active', id)
export const loadConnectSession = () => secret.get('hexbot.connect-session')
export const saveConnectSession = (token: string) => secret.set('hexbot.connect-session', token)
export const clearConnectSession = () => secret.delete('hexbot.connect-session')

/** How the bots' computer's screen streams to this phone; `auto` until the user picks. */
export async function loadComputerQuality(): Promise<ComputerQuality> {
  const saved = await AsyncStorage.getItem('hexbot.computer-quality')
  return (['1080p60', '1080p30', '720p60', '720p30'] as const).find(q => q === saved) ?? 'auto'
}
export const saveComputerQuality = (quality: ComputerQuality) =>
  AsyncStorage.setItem('hexbot.computer-quality', quality)

/** Experimental, on this phone only: Settings, Plugins opens as a table. Off until switched on. */
export const loadPluginsTable = async () =>
  (await AsyncStorage.getItem('hexbot.plugins-table')) === 'on'
export const savePluginsTable = (on: boolean) =>
  AsyncStorage.setItem('hexbot.plugins-table', on ? 'on' : 'off')

/** The files opened from each chat on this phone, newest first, for its Recent files. */
export async function loadOpenedFiles(): Promise<Record<string, ChatFile[]>> {
  try {
    const parsed: unknown = JSON.parse((await AsyncStorage.getItem('hexbot.recent-files')) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).map(([section, list]) => [
        section,
        Array.isArray(list)
          ? list.filter(
              (file): file is ChatFile =>
                typeof file?.path === 'string' &&
                typeof file?.name === 'string' &&
                typeof file?.at === 'number'
            )
          : []
      ])
    )
  } catch {
    return {}
  }
}
export const saveOpenedFiles = (bySection: Record<string, ChatFile[]>) =>
  AsyncStorage.setItem('hexbot.recent-files', JSON.stringify(bySection))
