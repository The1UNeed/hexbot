import type { VaultItem } from './types'
import {
  defaultVariable,
  initials,
  itemSubtitle,
  showsLetters,
  tileHue,
  variableFor
} from './vault'

const item = (fields: Partial<VaultItem>) =>
  ({
    bots: null,
    icon: null,
    id: 'i',
    notes: '',
    site: null,
    title: '',
    type: 'login',
    updated_at: null,
    url: '',
    username: '',
    ...fields
  }) as VaultItem

describe('the vault as both apps show it', () => {
  it('gives an item without an icon the first two characters of its title, as written', () => {
    expect(initials('homeassistant.local (alex)')).toBe('ho')
    expect(initials('Boat')).toBe('Bo')
    expect(initials('192.168.0.70')).toBe('19')
    expect(initials('  -- KV store')).toBe('KV')
    expect(initials('淘宝')).toBe('淘宝')
    expect(initials('***')).toBe('?')
  })

  it('colours a tile the same for the same title, and differently for most others', () => {
    expect(tileHue('Boat')).toBe(tileHue('boat'))
    expect(tileHue('Boat') % 30).toBe(0)

    const hues = new Set(
      ['gaggle.fun', 'Boat', 'homeassistant.local', 'Tello', '2degrees', 'GrabCAD'].map(tileHue)
    )

    expect(hues.size).toBeGreaterThan(3)
  })

  it('shows letters for logins and API keys, and what it is for the others', () => {
    expect(showsLetters({ type: 'login' })).toBe(true)
    expect(showsLetters({ type: 'api_key' })).toBe(true)
    expect(showsLetters({ type: 'ssh_key' })).toBe(false)
    expect(showsLetters({ type: 'identity' })).toBe(false)
  })

  it('says what tells two items apart', () => {
    expect(itemSubtitle(item({ site: 'example.com', username: 'alex' }))).toBe('example.com · alex')
    expect(
      itemSubtitle(
        item({ site: 'platform.openai.com', type: 'api_key', variable: 'OPENAI_API_KEY' })
      )
    ).toBe('platform.openai.com · $OPENAI_API_KEY')
    expect(itemSubtitle(item({ fingerprint: 'SHA256:x', host: '', type: 'ssh_key' }))).toBe(
      'SHA256:x'
    )
    expect(itemSubtitle(item({ name: 'Alex Liu', type: 'identity' }))).toBe('Alex Liu')
  })

  it('names a key as the daemon does', () => {
    expect(defaultVariable('OpenAI')).toBe('OPENAI_API_KEY')
    expect(defaultVariable('GitHub token')).toBe('GITHUB_TOKEN')
    expect(defaultVariable('Fly.io')).toBe('FLY_IO_API_KEY')
    expect(defaultVariable('1Password')).toBe('API_1PASSWORD_API_KEY')
    expect(defaultVariable('')).toBe('API_API_KEY')
    expect(defaultVariable('Hexbot Connect')).toBe('API_HEXBOT_CONNECT_API_KEY')
    expect(defaultVariable('x'.repeat(80))).toHaveLength(64)
    expect(defaultVariable('Straße')).toBe('STRA_E_API_KEY')
    expect(variableFor('', 'https://www.platform.openai.com/keys')).toBe(
      'PLATFORM_OPENAI_COM_API_KEY'
    )
    expect(variableFor(' OpenAI ', 'https://x.test')).toBe('OPENAI_API_KEY')
    expect(variableFor('', 'not a url')).toBe('API_API_KEY')
  })
})
