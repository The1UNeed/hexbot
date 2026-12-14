import { DeviceRoutes } from '@hermes/shared'
import { expect, it, vi } from 'vitest'

const paired = 'https://owl.hexbot.app'
const lan = 'http://192.168.7.30:9119'
const other = 'http://192.168.7.20:9119'

const ticket = (direct_lan: boolean) => ({
  ticket: 'one-time',
  routes: {
    id: 'owl',
    identity_key: 'key',
    direct_lan,
    lan_check: direct_lan ? 'opt-in' : null,
    origins: [lan, other, paired]
  }
})

it('compares authenticated routes, requires opt-in and falls back if the upgrade fails', async () => {
  const picker = new DeviceRoutes()

  let unavailable: string | undefined = other

  const probe = async (origin: string) => {
    if (origin === unavailable) {
      throw Error('Unrelated server')
    }

    await new Promise(resolve =>
      setTimeout(resolve, origin === lan ? 3 : origin === other ? 24 : 70)
    )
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

      if (on && !retry) {
        continue // No report until the socket upgrade succeeds.
      }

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

    const retry = async () => {
      const result = picker.dial(paired, async () => ticket(true), probe, true)
      await vi.runAllTimersAsync()

      return (await result).origin
    }

    unavailable = undefined
    expect([await retry(), await retry(), await retry()]).toEqual([lan, other, paired])
    picker.report(async () => {})
    unavailable = paired
    expect([await retry(), await retry()]).toEqual([lan, other])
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
  const forged = ticket(true)
  forged.routes.identity_key = 'untrusted'
  forged.routes.lan_check = 'different-pairing'
  const mint = vi.fn(async () => forged)

  let revoked = false

  const probe = async (address: string, hints: { id: string; identity_key: string }) => {
    if (address !== lan || (revoked && hints.id === 'owl.opt-in' && hints.identity_key === 'key')) {
      throw Error()
    }
  }

  const result = await picker.dial(paired, mint, probe)

  expect(result.origin).toBe(lan)
  expect(mint).toHaveBeenCalledWith(lan)
  revoked = true

  const unavailable = vi.fn(async () => {
    throw Error('HTTPS offline')
  })

  await expect(picker.dial(paired, unavailable, probe)).rejects.toThrow('HTTPS offline')
  expect(unavailable.mock.calls).toEqual([[paired]])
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
