import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JsonRpcGatewayClient } from '@hermes/shared'
import { remoteShows, resetNoticesForTests } from './notices'
const mock = vi.hoisted(() => ({
  getItem: vi.fn(async (): Promise<string | null> => null),
  daemons: vi.fn(async () => [] as { id: string; deviceId: string }[]),
  gateway: vi.fn(),
  os: 'ios',
  projectId: 'project-1' as string | undefined,
  status: 'granted',
  canAskAgain: true,
  request: vi.fn(),
  schedule: vi.fn(),
  openSettings: vi.fn(),
  token: vi.fn(),
  channel: vi.fn(),
  badge: vi.fn(),
  alerts: null as null | Record<string, ReturnType<typeof vi.fn>>
}))
vi.mock('./alerts', () => ({
  get alerts() {
    return mock.alerts
  }
}))
vi.mock('./storage', () => ({ loadDaemons: mock.daemons, loadToken: async (id: string) => id }))
vi.mock('./transport', () => ({ openGateway: mock.gateway, RevokedError: class extends Error {} }))
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: mock.getItem, setItem: vi.fn(async () => undefined) }
}))
vi.mock('react-native', () => ({
  Linking: { openSettings: mock.openSettings },
  Platform: {
    get OS() {
      return mock.os
    }
  }
}))
vi.mock('expo-constants', () => ({
  default: {
    get expoConfig() {
      return { extra: mock.projectId ? { eas: { projectId: mock.projectId } } : {} }
    }
  }
}))
vi.mock('expo-notifications', () => ({
  getPermissionsAsync: () =>
    Promise.resolve({ status: mock.status, canAskAgain: mock.canAskAgain }),
  scheduleNotificationAsync: mock.schedule,
  setNotificationHandler: vi.fn(),
  requestPermissionsAsync: mock.request,
  getExpoPushTokenAsync: mock.token,
  setNotificationChannelAsync: mock.channel,
  setBadgeCountAsync: mock.badge,
  AndroidImportance: { HIGH: 4 }
}))
import {
  allowPush,
  notificationTarget,
  presentNotice,
  pushPermission,
  registerPush,
  savePhoneSounds,
  setAppBadge,
  testNotification,
  watchPush
} from './push'

beforeEach(() => {
  resetNoticesForTests()
  mock.alerts = null
  mock.os = 'ios'
  mock.projectId = 'project-1'
  mock.status = 'granted'
  mock.canAskAgain = true
  mock.schedule.mockReset().mockResolvedValue('id')
  mock.openSettings.mockReset().mockResolvedValue(undefined)
  mock.request.mockReset().mockResolvedValue({ status: 'granted' })
  mock.token.mockReset().mockResolvedValue({ data: 'ExponentPushToken[abc]' })
  mock.channel.mockReset().mockResolvedValue(null)
})
describe('check-in push', () => {
  afterEach(() => vi.useRealTimers())
  it('registers this phone with the daemon, once per token', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true })
    await registerPush(rpc, 'device-1')
    await registerPush(rpc, 'device-1')
    expect(rpc).toHaveBeenCalledOnce()
    expect(mock.token).toHaveBeenCalledOnce()
    expect(mock.token).toHaveBeenCalledWith({ projectId: 'project-1' })
    expect(rpc).toHaveBeenCalledWith('hexbot.devices.set_push', {
      token: 'ExponentPushToken[abc]',
      platform: 'ios',
      sounds: { message: 6, done: 1, ask: 8, stopped: 1 }
    })
  })
  it('retries Expo and daemon failures while online, reusing an issued token', async () => {
    vi.useFakeTimers()
    mock.projectId = 'flaky'
    mock.token.mockRejectedValueOnce(new Error('offline'))
    const rpc = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({ ok: true })
    const stop = watchPush(rpc, 'flaky-device')
    await vi.advanceTimersByTimeAsync(5000)
    expect(rpc).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mock.token).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenCalledTimes(2)
    stop()
    const again = watchPush(rpc, 'flaky-device')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(mock.token).toHaveBeenCalledTimes(2)
    again()
  })
  it('does not register a late token on a connection the phone left', async () => {
    vi.useFakeTimers()
    mock.projectId = 'late'
    let finish!: (value: { data: string }) => void
    mock.token.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const rpc = vi.fn()
    const stop = watchPush(rpc, 'old-phone')
    await vi.advanceTimersByTimeAsync(0)
    stop()
    finish({ data: 'late-token' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mock.token).toHaveBeenCalledOnce()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('makes the Android channel before asking, as Android 13 needs', async () => {
    mock.os = 'android'
    mock.status = 'undetermined'
    const order: string[] = []
    mock.channel.mockImplementation(async () => order.push('channel'))
    mock.request.mockImplementation(async () => (order.push('ask'), { status: 'granted' }))
    await registerPush(vi.fn().mockResolvedValue({ ok: true }), 'android-device')
    expect(order.slice(0, 2)).toEqual(['channel', 'ask'])
    expect(mock.channel).toHaveBeenCalledWith('hex_ask_8', expect.objectContaining({ sound: 'hex_ask_8.wav' }))
    expect(mock.channel).toHaveBeenCalledWith('checkins', { name: 'Bot messages', importance: 4 })
  })
  it('asks once, and does nothing when the user says no', async () => {
    mock.status = 'undetermined'
    mock.request.mockResolvedValue({ status: 'denied' })
    const rpc = vi.fn()
    await registerPush(rpc)
    expect(mock.request).toHaveBeenCalledOnce()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('skips builds without an EAS project, and the web', async () => {
    const rpc = vi.fn()
    mock.projectId = undefined
    await registerPush(rpc)
    mock.projectId = 'project-1'
    mock.os = 'web'
    await registerPush(rpc)
    expect(mock.token).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('tolerates a daemon from before check-ins', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('unknown method: hexbot.devices.set_push'))
    await expect(registerPush(rpc)).resolves.toBeUndefined()
  })
  it('reads the section a notification opens, and on which daemon', () => {
    expect(notificationTarget({ section: 's1', device: 'd1' })).toEqual({ section: 's1', device: 'd1' })
    expect(notificationTarget({ section: 's1' })).toEqual({ section: 's1', device: null })
    expect(notificationTarget({})).toBeNull()
    expect(notificationTarget(null)).toBeNull()
    // A notice shown while the app was open can open a room.
    expect(notificationTarget({ room: 'r1', device: 'd1', local: true })).toEqual({
      section: '',
      room: 'r1',
      device: 'd1'
    })
  })
})
describe('notices while the app is open', () => {
  it('shows the bot and its words on this phone only, and opens that chat', async () => {
    await presentNotice({ title: 'Owl', body: 'Done.', section: 's1' }, 'd1')
    expect(mock.schedule).toHaveBeenCalledWith({
      content: { sound: 'hex_message_6.wav', title: 'Owl', body: 'Done.', data: { section: 's1', device: 'd1', local: true } },
      trigger: null
    })
    expect(remoteShows({ section: 's1' })).toBe(false)
  })
  it('allows the remote push if scheduling the local notice failed', async () => {
    mock.schedule.mockRejectedValueOnce(new Error('scheduling failed'))
    await expect(presentNotice({ title: 'Owl', body: 'Done.', section: 's1', id: 'reply' }, 'd1')).rejects.toThrow()
    expect(remoteShows({ section: 's1', device: 'd1', notice: 'reply' })).toBe(true)
    expect(remoteShows({ section: 's1' })).toBe(true)
  })
  it('shows nothing the system would not, and none in a build without pushes', async () => {
    mock.status = 'denied'
    await presentNotice({ title: 'Owl', body: 'Done.', section: 's1' }, null)
    mock.status = 'granted'
    mock.projectId = undefined
    await presentNotice({ title: 'Owl', body: 'Done.', section: 's1' }, null)
    expect(mock.schedule).not.toHaveBeenCalled()
  })
  it('gives an iPhone each bot’s own alert, and the daemon the key to seal pushes for it', async () => {
    mock.alerts = { publicKey: vi.fn(async () => 'key'), present: vi.fn(async () => undefined) }
    const rpc = vi.fn().mockResolvedValue({ ok: true })
    await registerPush(rpc, 'device-key')
    expect(rpc).toHaveBeenCalledWith('hexbot.devices.set_push', expect.objectContaining({ key: 'key' }))
    await presentNotice({ bot: 'owl', title: 'Owl in Plans', body: 'Done.', room: 'r1' }, 'd1')
    expect(mock.alerts.present).toHaveBeenCalledWith({
      bot: 'owl',
      title: 'Owl in Plans',
      body: 'Done.',
      sound: 'hex_message_6.wav',
      conversation: 'r1',
      device: 'd1',
      data: { room: 'r1', device: 'd1', local: true }
    })
    expect(mock.schedule).not.toHaveBeenCalled()
  })
  it('still registers when the phone cannot make a key', async () => {
    mock.alerts = { publicKey: vi.fn().mockRejectedValue(new Error('locked')) }
    const rpc = vi.fn().mockResolvedValue({ ok: true })
    await registerPush(rpc, 'device-locked')
    expect(rpc.mock.calls[0]![1]).not.toHaveProperty('key')
  })
  it('puts the unread count on the icon', () => {
    mock.badge.mockReset().mockResolvedValue(true)
    setAppBadge(4)
    setAppBadge(-1)
    expect(mock.badge.mock.calls).toEqual([[4], [0]])
  })
})
describe('turning notifications on', () => {
  it('asks while the system still shows its prompt, then registers this phone', async () => {
    mock.status = 'undetermined'
    const rpc = vi.fn().mockResolvedValue({ ok: true })
    await expect(allowPush(rpc, 'device-allow')).resolves.toBe('granted')
    expect(mock.request).toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledWith('hexbot.devices.set_push', expect.anything())
    expect(mock.openSettings).not.toHaveBeenCalled()
  })
  it('opens Settings once the system no longer asks', async () => {
    mock.status = 'denied'
    mock.canAskAgain = false
    const rpc = vi.fn()
    await expect(allowPush(rpc)).resolves.toBe('denied')
    expect(mock.openSettings).toHaveBeenCalledOnce()
    expect(mock.request).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('reports a build or platform that cannot take pushes', async () => {
    mock.os = 'web'
    await expect(pushPermission()).resolves.toEqual({ status: 'unavailable', canAsk: false })
    await expect(allowPush(vi.fn())).resolves.toBe('unavailable')
    expect(mock.request).not.toHaveBeenCalled()
  })
  it('shows a test on this phone at once', async () => {
    await testNotification()
    expect(mock.schedule).toHaveBeenCalledWith({
      content: expect.objectContaining({ title: 'Notifications are on' }),
      trigger: null
    })
  })
})

it('updates a live registration and plays only the chosen sound once per reply', async () => {
  const rpc = vi.fn().mockResolvedValue({ ok: true })
  const stop = watchPush(rpc, 'phone-sounds')
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce())
  const sounds = { message: 12, done: 20, ask: 0, stopped: 9 }
  await savePhoneSounds(sounds)
  await vi.waitFor(() => expect(rpc).toHaveBeenLastCalledWith('hexbot.devices.set_push', expect.objectContaining({ sounds })))
  stop()
  const item = { title: 'Owl', body: 'Done', section: 'chat', kind: 'done' as const }
  await Promise.all(['first', 'second', 'first'].map(id =>
    presentNotice({ ...item, id }, 'phone-sounds')
  ))
  expect(mock.schedule).toHaveBeenCalledTimes(2)
  expect(mock.schedule.mock.calls[0]![0].content.sound).toBe('hex_done_20.wav')
  expect(remoteShows({ section: 'chat', device: 'phone-sounds', notice: 'second' })).toBe(false)
  expect(remoteShows({ section: 'chat', device: 'phone-sounds', notice: 'first' })).toBe(false)
  expect(remoteShows({ section: 'chat', device: 'phone-sounds', notice: 'other' })).toBe(true)
  mock.os = 'android'
  await presentNotice({ ...item, kind: 'ask', id: 'third' }, 'phone-sounds')
  expect(mock.channel).toHaveBeenCalledWith('hex_ask_0', expect.objectContaining({ sound: null }))
  expect(mock.schedule.mock.calls[2]![0]).toMatchObject({ content: { sound: false }, trigger: { channelId: 'hex_ask_0' } })
})

it('updates an inactive pairing once it is reachable without reopening the active one', async () => {
  vi.useFakeTimers()
  const active = vi.fn()
  const other = vi.spyOn(JsonRpcGatewayClient.prototype, 'request').mockResolvedValue({})
  const close = vi.spyOn(JsonRpcGatewayClient.prototype, 'close')
  const stop = watchPush(active, 'phone-a')
  try {
    await vi.advanceTimersByTimeAsync(0)
    mock.daemons.mockResolvedValue([{ id: 'a', deviceId: 'phone-a' }, { id: 'b', deviceId: 'phone-b' }])
    mock.gateway.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const sounds = { message: 0, done: 1, ask: 8, stopped: 1 }
    await savePhoneSounds(sounds)
    await vi.advanceTimersByTimeAsync(0)
    expect(active).toHaveBeenLastCalledWith('hexbot.devices.set_push', expect.objectContaining({ sounds }))
    expect(other).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(mock.gateway.mock.calls.map(call => call[2])).toEqual(['b', 'b'])
    expect(other).toHaveBeenCalledExactlyOnceWith('hexbot.devices.set_push_sounds', { sounds })
    expect(close).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    other.mockRestore()
    close.mockRestore()
    vi.useRealTimers()
  }
})

it('syncs Silent to an inactive pairing even while permission is denied', async () => {
  vi.useFakeTimers()
  mock.status = 'denied'
  mock.daemons.mockResolvedValue([{ id: 'a', deviceId: 'active' }, { id: 'b', deviceId: 'inactive' }])
  const active = vi.fn()
  const other = vi.spyOn(JsonRpcGatewayClient.prototype, 'request').mockResolvedValue({})
  const stop = watchPush(active, 'active')
  try {
    const sounds = { message: 0, done: 1, ask: 8, stopped: 1 }
    await savePhoneSounds(sounds)
    await vi.advanceTimersByTimeAsync(0)
    expect(other).toHaveBeenCalledExactlyOnceWith('hexbot.devices.set_push_sounds', { sounds })
    expect(mock.token).not.toHaveBeenCalled()
    expect(mock.request).not.toHaveBeenCalled()
    mock.status = 'granted'
    await allowPush(active, 'active')
    expect(active).toHaveBeenCalledExactlyOnceWith('hexbot.devices.set_push', expect.objectContaining({ sounds }))
  } finally {
    stop()
    other.mockRestore()
    vi.useRealTimers()
  }
})

it('retries a failed sound change when switching daemons during sync', async () => {
  vi.useFakeTimers()
  const active = vi.fn()
  const other = vi.spyOn(JsonRpcGatewayClient.prototype, 'request').mockResolvedValue({})
  let stop = watchPush(active, 'first')
  try {
    await vi.advanceTimersByTimeAsync(0)
    mock.daemons.mockResolvedValue([{ id: 'a', deviceId: 'first' }, { id: 'b', deviceId: 'second' }])
    let connected!: () => void
    mock.gateway.mockClear().mockReturnValueOnce(new Promise<void>(resolve => { connected = resolve }))
    active.mockRejectedValueOnce(new Error('connection lost'))
    const sounds = { message: 0, done: 2, ask: 8, stopped: 1 }
    await savePhoneSounds(sounds)
    await vi.advanceTimersByTimeAsync(0)
    expect(active).toHaveBeenLastCalledWith('hexbot.devices.set_push', expect.objectContaining({ sounds }))
    stop()
    stop = watchPush(vi.fn(), 'second')
    connected()
    await vi.advanceTimersByTimeAsync(5000)
    expect(mock.gateway.mock.calls.map(call => call[2])).toEqual(['b', 'a'])
    expect(other).toHaveBeenCalledExactlyOnceWith('hexbot.devices.set_push_sounds', { sounds })
  } finally {
    stop()
    other.mockRestore()
    vi.useRealTimers()
  }
})

it('reclaims the token after switching between two pairings of one daemon', async () => {
  const lan = vi.fn()
  const connect = vi.fn()
  await registerPush(lan, 'lan')
  await registerPush(connect, 'connect')
  await registerPush(lan, 'lan')
  expect(lan).toHaveBeenCalledTimes(2)
})

it('syncs saved sounds on native startup even if the selected daemon is offline', async () => {
  vi.resetModules()
  vi.useFakeTimers()
  const { JsonRpcGatewayClient } = await import('@hermes/shared')
  const rpc = vi.spyOn(JsonRpcGatewayClient.prototype, 'request').mockResolvedValue({})
  try {
    const sounds = { message: 0, done: 12, ask: 8, stopped: 1 }
    mock.os = 'android'
    mock.getItem.mockResolvedValueOnce(JSON.stringify(sounds))
    mock.daemons.mockResolvedValue([{ id: 'offline', deviceId: 'a' }, { id: 'online', deviceId: 'b' }])
    mock.gateway.mockImplementation(async (_client, daemon) => {
      if (daemon.id === 'offline') throw new Error('offline')
    })
    await import('./tapped.native')
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc).toHaveBeenCalledExactlyOnceWith('hexbot.devices.set_push_sounds', { sounds })
    expect(mock.channel).toHaveBeenCalledWith('hex_done_12', expect.objectContaining({ sound: 'hex_done_12.wav' }))
    expect(mock.token).not.toHaveBeenCalled()
  } finally {
    rpc.mockRestore()
    vi.useRealTimers()
  }
})
