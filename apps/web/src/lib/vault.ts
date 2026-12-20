/**
 * The vault as both apps show it: item types, identity fields, and the
 * letter tile an item without a site icon gets. Pure, so the mobile app
 * shares it (`apps/mobile/src/Management.tsx`).
 */

import categories from './onepassword.json'
import type { IdentityField, VaultDetail, VaultItem, VaultItemType } from './types'

/** Types in the order Add offers them, with their names. */
export const VAULT_TYPES: { label: string; plural: string; type: VaultItemType }[] = [
  { label: 'Login', plural: 'Logins', type: 'login' },
  { label: 'API key', plural: 'API keys', type: 'api_key' },
  { label: 'SSH key', plural: 'SSH keys', type: 'ssh_key' },
  { label: 'Identity', plural: 'Identities', type: 'identity' }
]

export const ONEPASSWORD_TYPES = Object.entries(categories).map(([type, spec]) => ({
  type: type as VaultItemType,
  label: String(spec[1]),
  plural: String(spec[2])
}))

export const vaultTypes = (remote: boolean) => (remote ? ONEPASSWORD_TYPES : VAULT_TYPES)
export const onePasswordMatches = (query: string) =>
  '1password one password vault passwords'.includes(query.trim().toLowerCase())
export const ONEPASSWORD_SETUP =
  'Create a vault named Hexbot in 1Password. Give a service account read and write access to that vault alone. Keep the token outside the Hexbot vault.'
export const ONEPASSWORD_FILL =
  'In Auto and Bypass, Hexbot can type shared fields without asking. Manual asks first. A bot can see typed text in screenshots of the shared desktop.'
export const ONEPASSWORD_ACCESS =
  'Connecting makes this the default Vault. Every bot can use its items unless you restrict access per item. Your local vault stays on the daemon’s computer.'
export const ONEPASSWORD_DISCONNECT =
  'Hexbot will use your local vault again. Items in 1Password stay there.'
export const extendedType = (type: VaultItemType) => !VAULT_TYPES.some(t => t.type === type)

export function detailFields(type: VaultItemType, item?: VaultItem): VaultDetail[] {
  const spec = type === 'unsupported' ? [] : (categories[type][3] as string[][])
  const details = item?.details ?? []

  return [
    ...spec.map(
      ([key, label, kind]) =>
        details.find(d => d.key === key) ?? {
          key: key!,
          label: label!,
          kind: kind ?? 'Text',
          editable: true
        }
    ),
    ...details.filter(d => !spec.some(([key]) => key === d.key))
  ]
}

export function cardFields(type: VaultItemType) {
  const entries = type === 'identity' ? IDENTITY_FIELDS : detailFields(type)

  return [...entries, { key: 'notes', label: type === 'secure_note' ? 'Note' : 'Notes' }]
}

export const typeLabel = (type: VaultItemType): string =>
  VAULT_TYPES.find(item => item.type === type)?.label ??
  ONEPASSWORD_TYPES.find(item => item.type === type)?.label ??
  '1Password item'

/** An identity's fields in the order a form asks for them, as the daemon keeps them. */
export const IDENTITY_FIELDS: { autoComplete: string; key: IdentityField; label: string }[] = [
  { autoComplete: 'name', key: 'name', label: 'Full name' },
  { autoComplete: 'email', key: 'email', label: 'Email' },
  { autoComplete: 'tel', key: 'phone', label: 'Phone' },
  { autoComplete: 'organization', key: 'company', label: 'Company' },
  { autoComplete: 'address-line1', key: 'address1', label: 'Address' },
  { autoComplete: 'address-line2', key: 'address2', label: 'Address line 2' },
  { autoComplete: 'address-level2', key: 'city', label: 'City' },
  { autoComplete: 'address-level1', key: 'region', label: 'State or region' },
  { autoComplete: 'postal-code', key: 'postcode', label: 'Postal code' },
  { autoComplete: 'country-name', key: 'country', label: 'Country' },
  { autoComplete: 'bday', key: 'birthday', label: 'Birthday' },
  { autoComplete: 'off', key: 'passport', label: 'Passport number' },
  { autoComplete: 'off', key: 'license', label: "Driver's license number" },
  { autoComplete: 'off', key: 'national_id', label: 'ID number' }
]

export const byTitle = (items: VaultItem[]): VaultItem[] =>
  [...items].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))

/** The line under an item's title: what tells two of them apart. */
export function itemSubtitle(item: VaultItem): string {
  switch (item.type) {
    case 'api_key':
      return [item.site, item.variable ? `$${item.variable}` : ''].filter(Boolean).join(' · ')

    case 'ssh_key':
      return item.host || item.fingerprint || ''

    case 'identity':
      return item.name || ''

    default:
      return extendedType(item.type)
        ? typeLabel(item.type)
        : [item.site, item.username].filter(Boolean).join(' · ')
  }
}

/**
 * The two characters a tile shows for an item without a site icon: the
 * first two letters or digits of its title, as written, so "homeassistant"
 * shows "ho" and "Boat" shows "Bo".
 */
export function initials(title: string): string {
  const chars = Array.from(title).filter(char => /[\p{L}\p{N}]/u.test(char))

  return chars.slice(0, 2).join('') || '?'
}

/**
 * A tile's colour, the same for the same title on every device: a soft
 * background and a darker text of one hue, chosen by a hash of the title.
 */
export function tileHue(title: string): number {
  let hash = 0

  for (const char of title.toLowerCase()) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  }

  // Twelve hues, 30 degrees apart, so neighbours look different.
  return (hash % 12) * 30
}

/** Whether an item shows a letter tile when it has no site icon. */
export const showsLetters = (item: Pick<VaultItem, 'type'>): boolean =>
  item.type === 'login' || item.type === 'api_key'

/** A key nobody named reads like its service: OpenAI gives OPENAI_API_KEY (`vault::default_variable`). */
export function defaultVariable(title: string): string {
  // ASCII letters and digits only, as the daemon reads them.
  let name = title
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase()
    .replace(/^_+|_+$/g, '')

  if (!name || /^\d/.test(name)) {
    name = name ? `API_${name}` : 'API'
  }

  name = /(KEY|TOKEN|SECRET)$/.test(name) ? name : `${name}_API_KEY`

  // As the daemon does: never a name the shell or Hexbot reads, at most 64.
  return (reserved(name) ? `API_${name}` : name).slice(0, 64)
}

/**
 * The variable the daemon gives a key left without one: from its name, or
 * else its service's host without www., as `vault::save` does.
 */
export function variableFor(title: string, url: string): string {
  let host = ''

  try {
    const parsed = new URL(url.trim())

    host = /^https?:$/.test(parsed.protocol) ? parsed.hostname.replace(/^www\./, '') : ''
  } catch {
    host = ''
  }

  return defaultVariable(title.trim() || host || 'API')
}

/** Names a saved key must never replace (`reserved_variable` in vault.rs). */
const RESERVED = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TERM',
  'LANG',
  'IFS',
  'ENV',
  'BASH_ENV',
  'PS4',
  'PROMPT_COMMAND',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'JAVA_TOOL_OPTIONS',
  'PYTHONHOME',
  'PERL5LIB',
  'RUBYLIB',
  'ZDOTDIR'
])

const reserved = (name: string) =>
  RESERVED.has(name) ||
  ['LD_', 'DYLD_', 'HEXBOT_', 'HERMES_', 'LC_', 'BASH_FUNC_', 'GIT_CONFIG'].some(prefix =>
    name.startsWith(prefix)
  )
