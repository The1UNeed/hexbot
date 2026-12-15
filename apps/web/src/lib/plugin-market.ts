import type { Plugin, SkillCollection } from './types'

const SERVERS = [
  {
    id: 'github',
    title: 'GitHub',
    description: 'Work with repositories, issues and pull requests.',
    url: 'https://api.githubcopilot.com/mcp/',
    icon: 'github'
  },
  {
    id: 'linear',
    title: 'Linear',
    description: 'Track issues, cycles and projects.',
    url: 'https://mcp.linear.app/mcp',
    icon: 'linear'
  },
  {
    id: 'context7',
    title: 'Context7',
    description: 'Look up library documentation and code examples.',
    url: 'https://mcp.context7.com/mcp',
    icon: 'glyph:book-open'
  }
]

export interface ServerOffer {
  kind: 'server'
  id: string
  title: string
  description: string
  icon: string
  again: boolean
  url?: string
  command?: string
  /** Only the field names. The new account supplies every value. */
  keys: string[]
  bearer?: boolean
}

export interface CollectionOffer extends SkillCollection {
  kind: 'collection'
  icon: string
  available: string[]
  initial: string[]
}

export type MarketOffer = ServerOffer | CollectionOffer

function serverOffers(plugins: Plugin[]): ServerOffer[] {
  const installed = plugins.filter(p => p.server)

  // A named setup can restrict tools or select a workspace through extra headers.
  // Only the standard authorization form can be represented by a preset.
  const matches = (p: Plugin, url: string) =>
    p.server?.url?.replace(/\/$/, '') === url.replace(/\/$/, '') &&
    p.server.headers.every(field => field.key.toLowerCase() === 'authorization')

  const presets: ServerOffer[] = SERVERS.map(server => ({
    ...server,
    kind: 'server',
    again: installed.some(p => matches(p, server.url)),
    bearer: true,
    keys: ['Authorization']
  }))

  for (const plugin of installed) {
    const server = plugin.server!

    if (SERVERS.some(s => matches(plugin, s.url))) {
      continue
    }

    // Only reuse standard MCP paths. Other paths, queries, arguments and
    // the server's generated description can all contain credentials.
    const url = server.url
    presets.push({
      kind: 'server',
      id: plugin.name,
      title: plugin.name,
      description: 'Use this server with a separate account.',
      icon: plugin.icon,
      again: true,
      url: url && /^https?:\/\/[^/@?#]+(?:\/mcp)?\/?$/i.test(url) ? url : undefined,
      command: server.command,
      keys: (server.url ? server.headers : server.env).map(field => field.key)
    })
  }

  return presets
}

export function marketOffers(plugins: Plugin[], collections: SkillCollection[], query: string) {
  const needle = query.trim().toLowerCase()

  const used = new Set(
    plugins.flatMap(p => (p.kind === 'skill' ? [p.name] : (p.skills ?? []).map(s => s.name)))
  )

  const packs: CollectionOffer[] = []

  for (const collection of collections) {
    const { id, skills, title, author, description, repo } = collection

    const whole = [
      'skills',
      title,
      author,
      description,
      repo,
      id === 'agent-scripts' ? 'OpenClaw' : ''
    ]
      .join(' ')
      .toLowerCase()
      .includes(needle)

    const matches = skills.includes(needle)
      ? [needle]
      : whole
        ? skills
        : skills.filter(s => s.includes(needle))

    if (!matches.length) {
      continue
    }

    const available = (name: string) => !used.has(name) && !collection.unavailable?.includes(name)

    packs.push({
      ...collection,
      kind: 'collection',
      icon:
        id === 'tstack'
          ? 'glyph:git-pull-request'
          : id === 'pstack'
            ? 'glyph:code'
            : 'glyph:square-terminal',
      skills:
        matches === skills ? skills : [...matches, ...skills.filter(s => !matches.includes(s))],
      available: skills.filter(available),
      initial: matches.filter(available)
    })
  }

  const allServers = serverOffers(plugins)

  const servers = allServers.filter(s =>
    ['MCP servers', s.title, s.description, s.url, s.command, s.again ? 'another account' : '']
      .join(' ')
      .toLowerCase()
      .includes(needle)
  )

  return {
    packs,
    servers,
    count: packs.length + servers.length,
    total: collections.length + allServers.length
  }
}

export function offerAction(offer: MarketOffer): string {
  if (offer.kind === 'server') {
    return offer.again ? 'Add account' : 'Set up'
  }

  if (!offer.available.length) {
    return offer.unavailable?.length ? 'Unavailable' : 'Installed'
  }

  return offer.available.length < offer.skills.length
    ? `${offer.available.length} left`
    : `${offer.skills.length} skills`
}

export function offerKey(offer: MarketOffer): string {
  return offer.kind === 'server' && !offer.bearer
    ? 'custom-' + offer.id
    : offer.kind + '-' + offer.id
}

export function installName(offer: MarketOffer, plugins: Plugin[]): string {
  const used = new Set(
    plugins.filter(p => p.kind === 'package' || p.server).map(p => p.name.toLowerCase())
  )

  const base = offer.id.toLowerCase().slice(0, 64)

  if (offer.kind === 'server' && offer.again) {
    used.add(base)
  }

  let name = base

  for (let i = 2; used.has(name); i++) {
    name = base.slice(0, 63 - String(i).length) + '-' + i
  }

  return name
}

export function collectionUrl(offer: SkillCollection): string {
  return `https://github.com/${offer.repo}/tree/${offer.revision}/${offer.prefix}skills`
}

export function serverInstall(
  offer: ServerOffer,
  name: string,
  target: string,
  args: string,
  values: Record<string, string>
) {
  const credentials = Object.fromEntries(
    offer.keys.map(key => {
      const value = values[key] ?? ''

      return [
        key,
        offer.bearer && value.trim() ? 'Bearer ' + value.trim().replace(/^Bearer\s+/i, '') : value
      ]
    })
  )

  return {
    bots: [],
    name: name.trim(),
    description: offer.bearer ? offer.description : '',
    mcp: offer.command
      ? { command: target.trim(), args: args.split('\n').filter(Boolean), env: credentials }
      : { url: target.trim(), headers: credentials }
  }
}
