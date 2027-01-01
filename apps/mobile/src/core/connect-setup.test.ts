// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { HexConnectSetup } from '../screens/HexConnectSetup'

const app = vi.hoisted(() => ({
  openURL: vi.fn(),
  verify: vi.fn(),
  listeners: new Set<(state: string) => void>()
}))
vi.mock('./transport', () => ({ verifyTunnel: app.verify, HttpError: class extends Error {} }))
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'div',
  Linking: { openURL: app.openURL },
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, callback: (state: string) => void) => {
      app.listeners.add(callback)
      return { remove: () => app.listeners.delete(callback) }
    }
  }
}))
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  type Props = Record<string, unknown> & { children?: ReactNode }
  return {
    Text: ({ children }: Props) => createElement('p', null, children),
    Group: 'div',
    Row: (p: Props) => createElement('div', null, String(p.title)),
    Banner: (p: Props) => createElement('div', null, String(p.message)),
    Button: (p: Props) =>
      createElement(
        'button',
        {
          'data-testid': p.testID,
          disabled: p.disabled || p.busy,
          onClick: p.onPress
        },
        String(p.label)
      ),
    confirm: (_title: string, _detail: string, yes: () => void) => yes()
  }
})

const remote = { origin: 'https://home.example', id: 'home', identityKey: 'key' }
const url = 'https://connect.hexbot.app/connect/approve?code=ABCD-2345'
const click = (test: string) =>
  act(async () => {
    fireEvent.click(screen.getByTestId(test))
  })
const resume = () =>
  act(async () => {
    app.listeners.forEach(callback => callback('active'))
  })
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
beforeEach(() => {
  vi.useFakeTimers()
  app.verify.mockResolvedValue(remote)
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  vi.useRealTimers()
})

async function setup(registered = false, verifyUrl = url, settings = false) {
  const done = vi.fn()
  let result = 'pending'
  let selected = true
  const rpc = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'hexbot.connect.register_start')
      return { device_code: 'private', user_code: 'ABCD-2345', interval: 5, verify_url: verifyUrl }
    if (method === 'hexbot.connect.register_poll') {
      registered = result === 'approved'
      return { status: result }
    }
    if (method === 'hexbot.connect.disconnect') registered = false
    return registered
      ? { registered, daemon_id: 'home', tunnel_hostname: 'home.example' }
      : { registered }
  })
  const mobile: ComponentProps<typeof HexConnectSetup>['mobile'] = {
    active: {
      id: 'first',
      name: 'Home',
      kind: 'local',
      deviceId: 'phone',
      origin: 'http://home:9119'
    },
    rpc: rpc as never,
    sameSession: () => () => selected,
    connection: 'connected',
    setRemote: vi.fn(async route => {
      mobile.active = { ...mobile.active!, remote: route }
    })
  }
  await act(async () => {
    render(createElement(HexConnectSetup, { mobile, onDone: settings ? undefined : done }))
  })
  return {
    rpc,
    mobile,
    done,
    reply: (s: string) => {
      result = s
    },
    switchAway: () => {
      selected = false
    }
  }
}

it('can finish locally with no registration or browser', async () => {
  const { done, rpc, mobile } = await setup()
  await click('connect-setup-done')
  expect(done).toHaveBeenCalledOnce()
  expect(rpc.mock.calls).toEqual([['hexbot.connect.status']])
  expect(app.openURL).not.toHaveBeenCalled()
  expect(mobile.setRemote).not.toHaveBeenCalled()
})

it('registers once, checks on return, and verifies the same daemon before saving the route', async () => {
  const { rpc, mobile, reply } = await setup()
  await click('connect-setup')
  expect(app.openURL).toHaveBeenCalledWith(url)
  expect(screen.getByText('ABCD-2345')).toBeTruthy()
  expect(screen.queryByText('private')).toBeNull()
  await wait(5000)
  expect(rpc).toHaveBeenLastCalledWith('hexbot.connect.register_poll', { device_code: 'private' })
  expect(mobile.setRemote).not.toHaveBeenCalled()
  reply('approved')
  await resume()
  expect(app.verify).toHaveBeenCalledWith(
    'http://home:9119',
    expect.objectContaining({ daemon_id: 'home' })
  )
  expect(mobile.setRemote).toHaveBeenCalledWith(remote)
  expect(screen.getByText('Remote access is ready')).toBeTruthy()
  expect(app.listeners.size).toBe(0)
  await wait(10000)
  expect(mobile.setRemote).toHaveBeenCalledOnce()
})

it('uses an existing registration and can turn off just this phone', async () => {
  const { mobile, rpc } = await setup(true, url, true)
  await click('connect-setup')
  expect(mobile.setRemote).toHaveBeenCalledWith(remote)
  await click('connect-local-only')
  expect(mobile.setRemote).toHaveBeenLastCalledWith(null)
  expect(app.openURL).not.toHaveBeenCalled()
  expect(rpc.mock.calls.every(([method]) => method === 'hexbot.connect.status')).toBe(true)
  await click('connect-disconnect')
  expect(rpc).toHaveBeenCalledWith('hexbot.connect.disconnect')
})

it('rejects a non-approval link without opening it or polling', async () => {
  await setup(false, 'hexbot://demo')
  await click('connect-setup')
  expect(app.openURL).not.toHaveBeenCalled()
  expect(screen.getByText(/invalid Hex Connect approval link/)).toBeTruthy()
  expect(app.listeners.size).toBe(0)
})

it.each(['denied', 'expired'])(
  'keeps local access and allows retry when approval is %s',
  async status => {
    const { mobile, reply } = await setup()
    await click('connect-setup')
    reply(status)
    await resume()
    expect(screen.getByText(/expired|declined/)).toBeTruthy()
    expect(app.listeners.size).toBe(0)
    expect(mobile.setRemote).not.toHaveBeenCalled()
    expect(screen.getByText('Continue locally')).toBeTruthy()
    await click('connect-setup')
    expect(app.openURL).toHaveBeenCalledTimes(2)
  }
)

it('does not save to another daemon if the user switches during verification', async () => {
  const { mobile, switchAway } = await setup(true)
  app.verify.mockImplementation(async () => {
    switchAway()
    return remote
  })
  await click('connect-setup')
  expect(mobile.setRemote).not.toHaveBeenCalled()
})

it('stops polling when setup closes', async () => {
  const { rpc } = await setup()
  await click('connect-setup')
  cleanup()
  await wait(15000)
  expect(rpc).not.toHaveBeenCalledWith('hexbot.connect.register_poll', expect.anything())
  expect(app.listeners.size).toBe(0)
})

it('waits for a new tunnel without starting registration twice', async () => {
  const { reply, mobile, rpc } = await setup()
  app.verify.mockRejectedValueOnce(new TypeError('not ready'))
  await click('connect-setup')
  reply('approved')
  await resume()
  expect(mobile.setRemote).not.toHaveBeenCalled()
  await wait(2000)
  expect(mobile.setRemote).toHaveBeenCalledWith(remote)
  expect(
    rpc.mock.calls.filter(([method]) => method === 'hexbot.connect.register_start')
  ).toHaveLength(1)
})

it('leaves the phone local on a failed identity check', async () => {
  const { mobile } = await setup(true)
  app.verify.mockRejectedValueOnce(new Error('Wrong identity'))
  await click('connect-setup')
  expect(screen.getByText('Wrong identity')).toBeTruthy()
  await wait(10000)
  expect(app.verify).toHaveBeenCalledOnce()
  expect(mobile.setRemote).not.toHaveBeenCalled()
})
