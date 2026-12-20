import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, vi } from 'vitest'

import {
  vaultDelete,
  vaultGenerate,
  vaultIcons,
  vaultList,
  vaultReveal,
  vaultSave,
  vaultSetBots
} from '../../lib/api'
import type { Bot, VaultItem } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useVault } from '../../stores/vault'

import { VaultSettings } from './vault'

vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal()),
  vaultDelete: vi.fn().mockResolvedValue({}),
  vaultGenerate: vi.fn(),
  vaultIcons: vi.fn(),
  vaultList: vi.fn(),
  vaultReveal: vi.fn(),
  vaultSave: vi.fn(),
  vaultSetBots: vi.fn()
}))

vi.mock('../../components/ui/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))

const PNG = 'data:image/png;base64,iVBORw0KGgo='

const schoology: VaultItem = {
  bots: null,
  has_code: true,
  has_password: true,
  icon: 'icon-1',
  id: 'login-1',
  notes: '',
  site: 'app.schoology.com',
  title: 'Schoology',
  type: 'login',
  updated_at: 1,
  url: 'https://app.schoology.com/login',
  username: 'alex'
}

const router: VaultItem = {
  ...schoology,
  icon: null,
  id: 'login-2',
  site: null,
  title: '192.168.0.70',
  url: 'http://192.168.0.70',
  username: 'admin'
}

const openai: VaultItem = {
  bots: ['owl'],
  has_key: true,
  icon: null,
  id: 'key-1',
  notes: '',
  site: 'platform.openai.com',
  title: 'OpenAI',
  type: 'api_key',
  updated_at: 1,
  url: 'https://platform.openai.com',
  username: '',
  variable: 'OPENAI_API_KEY'
}

const deploy: VaultItem = {
  algorithm: 'ssh-ed25519',
  bots: null,
  fingerprint: 'SHA256:abc',
  has_passphrase: false,
  host: 'git@github.com',
  icon: null,
  id: 'ssh-1',
  notes: '',
  public_key: 'ssh-ed25519 AAAAC3Nz Deploy',
  site: null,
  title: 'Deploy',
  type: 'ssh_key',
  updated_at: 1,
  url: '',
  username: ''
}

const me: VaultItem = {
  bots: null,
  fields: ['name', 'city', 'passport'],
  icon: null,
  id: 'id-1',
  name: 'Alex Liu',
  notes: '',
  site: null,
  title: 'Personal',
  type: 'identity',
  updated_at: 1,
  url: '',
  username: ''
}

const bot = (name: string, display_name: string, primary = false) =>
  ({ display_name, name, primary }) as Bot

describe('Settings, Vault', () => {
  beforeEach(() => {
    vi.mocked(vaultList).mockResolvedValue({
      bots: ['hexbot', 'owl'],
      items: [router, deploy, openai, me, schoology],
      store: 'keychain'
    })
    vi.mocked(vaultIcons).mockResolvedValue({ icons: { 'icon-1': PNG } })
    useVault.getState().reset()
    useBots.setState({
      byName: { hexbot: bot('hexbot', 'HexBot', true), owl: bot('owl', 'Owl') },
      order: ['owl', 'hexbot']
    })
  })

  it('lists every type with its site icon or letters, who may use it and where the key is kept', async () => {
    render(<VaultSettings />)
    const login = await screen.findByTestId('vault-login-1')
    expect(within(login).getByText('Schoology')).toBeVisible()
    expect(within(login).getByText('app.schoology.com · alex')).toBeVisible()
    expect(within(login).getByText('Every bot')).toBeVisible()
    // The site's own icon, from the vault.
    await waitFor(() => expect(login.querySelector('img')).toHaveAttribute('src', PNG))
    // No icon: the title's first two characters.
    expect(within(screen.getByTestId('vault-login-2')).getByText('19')).toBeVisible()
    expect(
      within(screen.getByTestId('vault-key-1')).getByText('platform.openai.com · $OPENAI_API_KEY')
    ).toBeVisible()
    expect(within(screen.getByTestId('vault-key-1')).getByText('Owl')).toBeVisible()
    expect(within(screen.getByTestId('vault-ssh-1')).getByText('git@github.com')).toBeVisible()
    expect(within(screen.getByTestId('vault-id-1')).getByText('Alex Liu')).toBeVisible()
    expect(
      screen.getByText("The vault's key is in the keychain of the daemon's computer.")
    ).toBeVisible()

    // A type at a time.
    fireEvent.click(screen.getByRole('button', { name: 'API keys' }))
    expect(screen.queryByTestId('vault-login-1')).toBeNull()
    expect(screen.getByTestId('vault-key-1')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(screen.getByTestId('vault-login-1')).toBeVisible()
  })

  it('shows a password only when asked, and shares with chosen bots', async () => {
    vi.mocked(vaultReveal).mockResolvedValue({
      code: { code: '123456', valid_for: 20 },
      item: schoology,
      password: 'hunter2'
    })
    let answer: (value: { item: VaultItem }) => void = () => undefined
    vi.mocked(vaultSetBots).mockReturnValue(new Promise(resolve => (answer = resolve)))
    render(<VaultSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Schoology/ }))
    expect(screen.queryByText('hunter2')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(await screen.findByText('hunter2')).toBeVisible()
    expect(screen.getByText('123456')).toBeVisible()
    expect(vaultReveal).toHaveBeenCalledWith('login-1')

    // Every bot is on; taking HexBot away names the rest.
    const bots = screen.getByRole('group', { name: 'Bots that use Schoology' })
    fireEvent.click(within(bots).getByRole('button', { name: 'HexBot' }))
    await waitFor(() => expect(vaultSetBots).toHaveBeenCalledWith('login-1', ['owl'], null))
    // Until it saves, no second change can start from the old list.
    expect(within(bots).getByRole('button', { name: 'Owl' })).toBeDisabled()
    answer({ item: { ...schoology, bots: ['owl'] } })
    expect(await screen.findByText('Give to every bot')).toBeVisible()
    expect(screen.getByTestId('vault-login-1')).toHaveTextContent('Owl')
  })

  it('keeps custom field labels, values and edits on the same 1Password version', async () => {
    const field = (label: string, index: number) => ({
      editable: true,
      key: 'field_' + index,
      kind: 'Text',
      label
    })

    const listed: VaultItem = {
      ...me,
      type: 'secure_note',
      title: 'Travel',
      version: 1,
      details: [field('Airline', 0), field('Hotel', 1)]
    }

    const item = { ...listed, version: 2, details: [field('Hotel', 0), field('Airline', 1)] }
    vi.mocked(vaultList).mockResolvedValue({ bots: [], items: [listed], store: 'onepassword' })
    vi.mocked(vaultReveal).mockResolvedValue({ item, values: { field_0: 'Inn', field_1: 'Air' } })
    vi.mocked(vaultSave).mockResolvedValue({ item })
    render(<VaultSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Travel/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const hotel = await screen.findByLabelText('Hotel')
    expect(hotel).toHaveValue('Inn')
    fireEvent.change(hotel, { target: { value: 'Lodge' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(vaultSave).toHaveBeenCalledWith({
        id: item.id,
        values: { field_0: 'Lodge' },
        version: 2
      })
    )
  })

  it('adds a login and an API key, makes an SSH key, and deletes one', async () => {
    vi.mocked(vaultSave)
      .mockResolvedValueOnce({ item: { ...router, id: 'login-3', title: 'Example' } })
      .mockResolvedValueOnce({
        item: { ...openai, id: 'key-2', title: 'Fly.io', variable: 'FLY_IO_API_KEY' }
      })
    vi.mocked(vaultGenerate).mockResolvedValue({
      item: { ...deploy, id: 'ssh-2', title: 'Server' }
    })
    render(<VaultSettings />)
    await screen.findByTestId('vault-login-1')

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(await screen.findByTestId('vault-add-login'))
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: ' https://example.com ' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } })
    fireEvent.click(save)
    await waitFor(() =>
      expect(vaultSave).toHaveBeenCalledWith({
        notes: '',
        password: 'pw',
        title: '',
        type: 'login',
        url: 'https://example.com',
        username: ''
      })
    )
    expect(await screen.findByTestId('vault-login-3')).toBeVisible()

    // An API key names its variable from its name unless told otherwise.
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(await screen.findByTestId('vault-add-api_key'))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Fly.io' } })
    expect(screen.getByLabelText('Variable')).toHaveAttribute('placeholder', 'FLY_IO_API_KEY')
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: ' fo1_secret ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(vaultSave).toHaveBeenLastCalledWith({
        key: 'fo1_secret',
        notes: '',
        title: 'Fly.io',
        type: 'api_key',
        url: ''
      })
    )
    expect(await screen.findByTestId('vault-key-2')).toBeVisible()

    // A new SSH key is made by the daemon.
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(await screen.findByTestId('vault-add-ssh_key'))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Server' } })
    fireEvent.click(screen.getByRole('button', { name: 'Make key' }))
    await waitFor(() =>
      expect(vaultGenerate).toHaveBeenCalledWith({ host: '', notes: '', title: 'Server' })
    )
    expect(await screen.findByTestId('vault-ssh-2')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /Schoology/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(vaultDelete).toHaveBeenCalledWith('login-1'))
    await waitFor(() => expect(screen.queryByTestId('vault-login-1')).toBeNull())
  })

  it('keeps an identity hidden until asked and edits it from what it holds', async () => {
    vi.mocked(vaultReveal).mockResolvedValue({
      fields: { city: 'Auckland', name: 'Alex Liu', passport: 'LA123456' },
      item: me
    })
    vi.mocked(vaultSave).mockResolvedValue({ item: { ...me, fields: ['name', 'city'] } })
    render(<VaultSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Personal/ }))
    expect(screen.queryByText('LA123456')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }))
    expect(await screen.findByText('LA123456')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const passport = await screen.findByLabelText('Passport number')
    expect(passport).toHaveValue('LA123456')
    fireEvent.change(passport, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(vaultSave).toHaveBeenCalledWith({ fields: { passport: '' }, id: 'id-1' })
    )
  })

  it('sends only what an edit changed, whatever changed elsewhere meanwhile', async () => {
    vi.mocked(vaultReveal).mockResolvedValue({ item: schoology, password: 'hunter2' })
    vi.mocked(vaultSave).mockResolvedValue({ item: schoology })
    render(<VaultSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Schoology/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(await screen.findByLabelText('Notes'), { target: { value: 'school' } })
    // Another app renames it while this form is open.
    act(() =>
      useVault.setState(state => ({
        items: state.items.map(item =>
          item.id === 'login-1' ? { ...item, title: 'School', username: 'alex2' } : item
        )
      }))
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(vaultSave).toHaveBeenCalledWith({ id: 'login-1', notes: 'school' }))
  })

  it('says what to do when the vault is empty', async () => {
    vi.mocked(vaultList).mockResolvedValue({ bots: [], items: [], store: null })
    render(<VaultSettings />)
    expect(await screen.findByText(/Your vault is empty/)).toBeVisible()
  })
})
