import { DeviceRoutes } from '@hermes/shared'
import { expect, it, vi } from 'vitest'

const paired = 'https://owl.hexbot.app'
const lan = 'http://192.168.7.30:9119'
const other = 'http://192.168.7.20:9119'

const ticket = (direct_lan: boolean) => ({
  ticket: 'one-time',
  routes: { id: 'owl', identity_key: 'key', direct_lan, origins: [lan, other, paired] }
})

it('compares authenticated routes, requires opt-in and falls back if the upgrade fails', async () => {
  const picker = new DeviceRoutes()

  const probe = async (origin: string) => {
    if (origin === other) {throw Error('Unrelated server')}
    await new Promise(resolve => setTimeout(resolve, origin === lan ? 3 : 70))
  }

  vi.useFakeTimers()

  try {
    for (const [on, retry, expected] of [
      [false, false, paired],
      [true, false, lan],
      [true, true, paired]
    ] as const) {
      const result = picker.dial(paired, async () => ticket(on), probe, retry)
      await vi.runAllTimersAsync()
      expect((await result).origin).toEqual(expected)
      const send = vi.fn(async () => {})
      picker.report(send)
      expect(send).toHaveBeenCalledWith({
        routes: expect.arrayContaining([
          expect.objectContaining({ address: '192.168.7.20:9119', state: 'unavailable' }),
          expect.objectContaining({
            address: '192.168.7.30:9119',
            latency_ms: 3,
            state: !on ? 'disabled' : retry ? 'standby' : 'active'
          })
        ])
      })
    }
  } finally {
    vi.useRealTimers()
  }
})
it('uses a fresh identity proof for failover and forgets withdrawn routes', async () => {
  const picker = new DeviceRoutes()
  await picker.dial(
    paired,
    async () => ticket(true),
    async () => {}
  )
  const mint = vi.fn(async () => ticket(true))

  const result = await picker.dial(paired, mint, async address => {
    if (address !== lan) {throw Error()}
  })

  expect(result.origin).toBe(lan)
  expect(mint).toHaveBeenCalledWith(lan)
  await picker.dial(
    paired,
    async () => ({ ticket: 'old-daemon' }),
    async () => {}
  )
  const verify = vi.fn(async () => {})
  expect(await picker.dial(paired, async () => ({ ticket: 'original' }), verify)).toEqual({
    origin: paired,
    ticket: 'original'
  })
  expect(verify).not.toHaveBeenCalled()
})
