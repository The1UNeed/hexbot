import {
  DEFAULT_SERVER_ICON,
  DEFAULT_SKILL_ICON,
  packageIcon,
  pluginFormIcon,
  serverIcon,
  skillIcon
} from './plugin-icons'
import type { PluginForm } from './types'

describe('plugin icons', () => {
  it('gives a bundled skill its own icon, then its category icon', () => {
    expect(skillIcon({ category: 'productivity', name: 'notion', source: 'bundled' })).toBe(
      'notion'
    )
    expect(skillIcon({ category: 'documents', name: 'new-one', source: 'bundled' })).toBe(
      'glyph:file-text'
    )
  })

  it('gives skills you or a bot wrote the default icon', () => {
    expect(skillIcon({ category: 'productivity', name: 'notion', source: 'library' })).toBe(
      DEFAULT_SKILL_ICON
    )
    expect(skillIcon({ name: 'my-routine', source: 'bot' })).toBe(DEFAULT_SKILL_ICON)
  })

  it('finds a brand in a server name, then its command or URL', () => {
    expect(serverIcon('github')).toBe('github')
    expect(serverIcon('work-repos', { url: 'https://api.githubcopilot.com/mcp/' })).toBe('github')
    expect(
      serverIcon('docs', {
        args: ['-y', '@notionhq/notion-mcp-server'],
        command: 'npx',
        env: [],
        headers: [],
        transport: 'stdio'
      })
    ).toBe('notion')
    expect(
      serverIcon('issues', {
        env: [],
        headers: [],
        transport: 'http',
        url: 'https://mcp.linear.app/mcp'
      })
    ).toBe('linear')
    expect(
      serverIcon('my-drive', {
        args: ['google-drive'],
        command: 'uvx',
        env: [],
        headers: [],
        transport: 'stdio'
      })
    ).toBe('googledrive')
  })

  it('ignores the program that runs a server and words inside words', () => {
    expect(
      serverIcon('tools', {
        args: ['run', '-i', 'mcp/github'],
        command: 'docker',
        env: [],
        headers: [],
        transport: 'stdio'
      })
    ).toBe('github')
    expect(
      serverIcon('local', {
        args: ['-m', 'server'],
        command: 'python',
        env: [],
        headers: [],
        transport: 'stdio'
      })
    ).toBe(DEFAULT_SERVER_ICON)
    expect(serverIcon('sandbox')).toBe(DEFAULT_SERVER_ICON)
    expect(
      serverIcon('chat', {
        args: ['-y', '@modelcontextprotocol/server-slack'],
        command: 'npx',
        env: [],
        headers: [],
        transport: 'stdio'
      })
    ).toBe('slack')
    expect(
      serverIcon('mine', {
        env: [],
        headers: [],
        transport: 'http',
        url: 'https://mine.up.railway.app/mcp'
      })
    ).toBe(DEFAULT_SERVER_ICON)
  })

  it('gives an installed collection its own icon, other packages a plain one', () => {
    expect(packageIcon('pstack')).toBe('pstack')
    expect(packageIcon('constructor')).toBe('glyph:package')
  })

  it('gives a plugin card the icon of what it installs', () => {
    const form: Omit<PluginForm, 'id'> = {
      action: 'install',
      bot: 'Owl',
      fields: [],
      kind: 'plugin',
      name: 'Plugin'
    }

    expect(
      pluginFormIcon({ ...form, id: 'package:repos', run: ['https://api.githubcopilot.com/mcp/'] })
    ).toBe('github')
    expect(pluginFormIcon({ ...form, id: 'package:my-skills', run: [] })).toBe('glyph:package')
    expect(pluginFormIcon({ ...form, icon: 'glyph:server', id: 'package:tools' })).toBe(
      DEFAULT_SERVER_ICON
    )
    expect(pluginFormIcon({ ...form, icon: 'glyph:server', id: 'connector:mcp:github' })).toBe(
      'github'
    )
  })
})

describe('brand logos', () => {
  it("draws Google's and Microsoft's own files, never a glyph on a colour", async () => {
    const { BRAND_ICONS } = await import('./connector-icons')
    const { BRAND_LOGOS } = await import('./brand-logos')

    const theirs = Object.keys(BRAND_ICONS).filter(key => /^(gmail|google|microsoft)/.test(key))

    // Chrome and Maps are skills' icons, not connectors: still Simple Icons.
    const official = theirs.filter(key => !['googlechrome', 'googlemaps'].includes(key))

    expect(official).toHaveLength(15)

    for (const key of official) {
      expect(BRAND_ICONS[key], key).toMatchObject({ logo: true })
      expect(BRAND_ICONS[key]!.path, key).toBeUndefined()
      expect(BRAND_LOGOS[key], key).toBeTruthy()
    }

    // Every file drawn has an entry that names it, and the other way round.
    const logos = Object.keys(BRAND_ICONS).filter(key => BRAND_ICONS[key]!.logo)

    expect(Object.keys(BRAND_LOGOS).sort()).toEqual(logos.sort())
  })

  it('has artwork for every icon the daemon sends', async () => {
    const { BRAND_ICONS } = await import('./connector-icons')

    const { default: connectors } =
      await import('../../../../backend/hexbot-core/src/connectors.json')

    for (const { icon, id } of connectors) {
      expect(icon.startsWith('glyph:') || icon in BRAND_ICONS, id).toBe(true)
    }
  })
})
