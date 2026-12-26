import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'

import {
  accountsDisconnect,
  accountsSignInCancel,
  accountsSignInFinish,
  accountsSignInPoll,
  accountsSignInStart,
  connectorsTest
} from '../lib/api'
import type { AccountSignIn, Connector } from '../lib/types'

import { ServerSignIn } from './server-sign-in'
import { confirm } from './ui/confirm'

vi.mock('./ui/confirm', () => ({ confirm: vi.fn() }))
vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal()),
  accountsDisconnect: vi.fn(),
  accountsSignInCancel: vi.fn(),
  accountsSignInFinish: vi.fn(),
  accountsSignInPoll: vi.fn(),
  accountsSignInStart: vi.fn(),
  connectorsTest: vi.fn()
}))

const server = (sign_in: NonNullable<Connector['mcp']>['sign_in']) =>
  ({
    id: 'mcp:linear',
    mcp: { running: false, sign_in, tool_count: null, transport: 'http' },
    name: 'linear'
  }) as unknown as Connector

const signedOut = server({ expired: false, service: 'mcp:linear', signed_in: false })

const login: AccountSignIn = {
  login_id: 'l1',
  message: '',
  mode: 'browser',
  redirect_uri: 'http://127.0.0.1:9119/oauth/mcp',
  service: 'mcp:linear',
  status: 'pending',
  url: 'https://linear.example/authorize?x=1'
}

describe('MCP server sign-in', () => {
  let opened: string[]

  beforeEach(() => {
    opened = []
    vi.spyOn(window, 'open').mockImplementation(url => {
      opened.push(String(url))

      return null
    })
    vi.mocked(accountsSignInStart).mockReset().mockResolvedValue(login)
    vi.mocked(accountsSignInPoll).mockResolvedValue(login)
    vi.mocked(accountsSignInCancel).mockResolvedValue({ ...login, status: 'cancelled' })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows nothing for a server that needs no sign-in', () => {
    const { container } = render(<ServerSignIn connector={server(null)} onChange={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('signs in with the address a browser elsewhere ended on, then tests the server', async () => {
    // Never through Hex Connect, which only Google uses.
    vi.stubGlobal('location', { ...window.location, hostname: 'amber-otter-1234.hexbot.app' })
    vi.mocked(accountsSignInFinish).mockResolvedValue({ ...login, status: 'done' })
    vi.mocked(connectorsTest).mockResolvedValue({ message: 'No answer.', ok: false } as never)
    const onChange = vi.fn().mockResolvedValue(undefined)
    render(<ServerSignIn connector={signedOut} onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign in to linear' }))
    await screen.findByText(/Finish signing in on the linear page/)
    expect(accountsSignInStart).toHaveBeenCalledWith('mcp:linear', [], undefined)
    expect(opened).toEqual([login.url])

    const back = 'http://127.0.0.1:9119/oauth/mcp?code=c&state=s'
    fireEvent.change(screen.getByLabelText('The address the browser ended on'), {
      target: { value: back }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    await waitFor(() => expect(accountsSignInFinish).toHaveBeenCalledWith('l1', back))
    expect(connectorsTest).toHaveBeenCalledWith('mcp:linear')
    // It signed in, but the server still doesn't answer: said, and reloaded.
    expect(await screen.findByRole('alert')).toHaveTextContent('No answer.')
    expect(onChange).toHaveBeenCalled()
  })

  it("does not open a page only the daemon's computer can load", async () => {
    vi.stubGlobal('location', { ...window.location, hostname: '192.168.1.20' })
    vi.mocked(accountsSignInStart).mockResolvedValue({
      ...login,
      url: 'http://localhost:3773/oauth/authorize?x=1'
    })
    render(<ServerSignIn connector={signedOut} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to linear' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("only on the daemon's computer")
    expect(opened).toEqual([])
    expect(accountsSignInCancel).toHaveBeenCalledWith('l1')
  })

  it('signs out once confirmed', async () => {
    vi.mocked(confirm).mockResolvedValue(true)
    vi.mocked(accountsDisconnect).mockResolvedValue({} as never)
    const onChange = vi.fn().mockResolvedValue(undefined)
    render(
      <ServerSignIn
        connector={server({ expired: false, service: 'mcp:linear', signed_in: true })}
        onChange={onChange}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(accountsDisconnect).toHaveBeenCalledWith('mcp:linear')
  })
})
