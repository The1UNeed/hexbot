import { expect, it } from 'vitest'

import { collectionUrl, installName, marketOffers, serverInstall } from './plugin-market'
import type { Plugin, SkillCollection } from './types'

const plugin = (name: string): Plugin => ({
  name,
  id: name,
  kind: 'package',
  bots: [],
  ready: true,
  category: 'mcp',
  description: '',
  icon: '',
  state: 'ready',
  state_text: ''
})

const collection: SkillCollection = {
  id: 'test',
  title: 'Test',
  author: 'Author',
  description: 'Review code',
  repo: 'owner/example',
  prefix: '',
  revision: 'abc',
  skills: ['review', 'review-tests', 'plan']
}

it('prioritizes an exact skill name and leaves installed skills out of the next install', () => {
  const match = marketOffers([], [collection], 'Review').packs[0]!
  expect(match.initial).toEqual(['review'])

  const installed: Plugin = {
    ...plugin('test'),
    category: 'skills',
    skills: [{ name: 'review', description: '' }]
  }

  const more = marketOffers([installed], [{ ...collection, unavailable: ['plan'] }], '').packs[0]!
  expect(more.initial).toEqual(['review-tests'])
  expect(more.available).toEqual(['review-tests'])
  expect(installName(more, [installed])).toBe('test-2')
})

it('links to the skills folder, or above it when a collection has several', () => {
  const tree = 'https://github.com/owner/example/tree/abc/'
  expect(collectionUrl(collection)).toBe(tree + 'skills')
  expect(collectionUrl({ ...collection, folders: ['skills'], prefix: 'pack/' })).toBe(
    tree + 'pack/skills'
  )
  expect(collectionUrl({ ...collection, folders: ['one/skills', 'two/skills'] })).toBe(tree)
})

it.each(['/account/private-token', '/mcp?workspace=private-key', '/mcp#private-key'])(
  'asks for a fresh server URL for %s and omits header hints',
  path => {
    const installed: Plugin = {
      ...plugin('work'),
      description: 'private account',
      server: {
        url: 'https://example.org' + path,
        transport: 'http',
        headers: [{ key: 'Authorization', set: true, hint: 'private-hint' }],
        env: []
      }
    }

    const offer = marketOffers([installed], [], 'work').servers.find(s => s.again)!
    expect(offer.url).toBeUndefined()
    expect(JSON.stringify(offer)).not.toContain('private')
    expect(offer.keys).toEqual(['Authorization'])
  }
)

it('keeps a named repeat offer for a preset URL with custom headers', () => {
  const url = 'https://api.githubcopilot.com/mcp/'

  const account: Plugin = {
    ...plugin('github-readonly'),
    server: {
      url,
      transport: 'http',
      env: [],
      headers: ['Authorization', 'X-MCP-Readonly'].map(key => ({ key, set: true, hint: null }))
    }
  }

  const offer = marketOffers([account], [], 'github-readonly').servers[0]!
  expect(offer.again).toBe(true)
  const headers = { Authorization: 'Bearer fresh', 'X-MCP-Readonly': 'true' }
  expect(serverInstall(offer, 'work', offer.url!, '', headers).mcp).toEqual({ url, headers })
})

it('offers a single preset for several accounts and starts the next one with no grants', () => {
  const url = 'https://mcp.linear.app/mcp'

  const installed = ['linear', 'linear-2'].map((name): Plugin => ({
    ...plugin(name),
    server: { url: url + '/', transport: 'http', env: [], headers: [] }
  }))

  const { servers } = marketOffers(installed, [], 'Linear')
  expect(servers).toHaveLength(1)
  const offer = servers[0]!
  expect(offer.again).toBe(true)
  expect(
    serverInstall(offer, installName(offer, installed), url, '', { Authorization: 'Bearer fresh' })
  ).toMatchObject({
    bots: [],
    name: 'linear-3',
    mcp: { url, headers: { Authorization: 'Bearer fresh' } }
  })
})
