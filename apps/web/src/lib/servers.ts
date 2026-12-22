/**
 * OpenAI-compatible servers the user adds in Settings, Providers. Pure, so
 * the web and mobile forms build the same request and say the same things.
 */

import type { Provider } from './types'

/** The built-in provider whose row offers to add a server. */
export const SERVER_PROVIDER = 'custom'

export const SERVER_TITLE = 'OpenAI-compatible server'

export const SERVER_DESCRIPTION =
  'Ollama, LM Studio, vLLM, llama.cpp, or any server with an OpenAI-style API'

export const SERVER_ADDRESS_HINT =
  "The address the daemon's computer uses. localhost means that computer."

export const SERVER_WINDOW_HINT =
  'Tokens the model can read at once. Leave empty and Hexbot assumes 32,768.'

export const SERVER_ADDRESS_PLACEHOLDER = 'http://127.0.0.1:11434/v1'

/** The providers with a key, a sign-in or an address, as both clients group them. */
export const PROVIDERS_SAVED_TITLE = 'Your providers'

export const TRUST_CERTIFICATE = 'Trust this certificate'

export const TRUST_CERTIFICATE_HINT =
  'Trust it only if this is your server. Its SHA-256 fingerprint should match the one the server shows:'

export const FORGET_CERTIFICATE_NOTE =
  'The trusted certificate is forgotten when you save. The server then needs one from a public authority.'

/** A server's own certificate, trusted for the address that showed it. */
export interface TrustedCertificate {
  address: string
  fingerprint: string
}

export interface ServerDraft {
  address: string
  /** One the user just chose to trust; null to forget the saved one on save. */
  certificate?: null | TrustedCertificate
  /** True to remove the saved key on save. */
  forgetKey: boolean
  key: string
  name: string
  window: string
}

export function serverDraft(provider?: Provider): ServerDraft {
  return {
    address: provider?.server?.base_url ?? '',
    forgetKey: false,
    key: '',
    name: provider?.server ? provider.label : '',
    window: provider?.server?.context_length ? String(provider.server.context_length) : ''
  }
}

/** The context window typed, null for none, or undefined when it is not a number. */
export function parseWindow(text: string): null | number | undefined {
  const digits = text.replace(/[\s,._]/g, '')

  if (!digits) {
    return null
  }

  if (!/^\d+$/.test(digits)) {
    return undefined
  }

  const tokens = Number(digits)

  return tokens >= 1024 && tokens <= 10_000_000 ? tokens : undefined
}

/** What the form can't send yet, or null when it can. */
export function serverDraftProblem(draft: ServerDraft): null | string {
  if (!draft.name.trim()) {
    return 'Give the server a name.'
  }

  if (!draft.address.trim()) {
    return "Enter the server's address."
  }

  if (parseWindow(draft.window) === undefined) {
    return 'Context window must be a number of tokens from 1,024 to 10,000,000.'
  }

  return null
}

/**
 * The key to send: a typed one, '' to remove the saved one, or nothing to
 * keep it.
 */
export function serverKey(draft: ServerDraft): string | undefined {
  if (draft.key.trim()) {
    return draft.key.trim()
  }

  return draft.forgetKey ? '' : undefined
}

const origin = (address: string) =>
  /^https:\/\/[^/?#]+/i.exec(address.trim())?.[0].toLowerCase()

/** Whether a certificate was shown by the server now in the form. */
export function certificateApplies(certificate: TrustedCertificate, address: string): boolean {
  return origin(certificate.address) !== undefined && origin(certificate.address) === origin(address)
}

/**
 * The certificate to send: the one just trusted, '' to forget the saved one,
 * or nothing to keep it.
 */
function serverCertificate({ address, certificate }: ServerDraft): { certificate?: string } {
  if (certificate === null) {
    return { certificate: '' }
  }

  return certificate && certificateApplies(certificate, address)
    ? { certificate: certificate.fingerprint }
    : {}
}

/** The certificate the daemon stopped at, when that is why a test or save failed. */
export function refusedCertificate(error: unknown, address: string): null | TrustedCertificate {
  const data = (error as { data?: { certificate?: unknown } } | null)?.data
  const fingerprint = data?.certificate

  return typeof fingerprint === 'string' && fingerprint ? { address, fingerprint } : null
}

export type ServerStatus = 'checking' | 'connected' | 'unreachable'

export const SERVER_STATUS_LABELS: Record<ServerStatus, string> = {
  checking: 'Checking',
  connected: 'Connected',
  unreachable: "Can't connect"
}

export function serverSaveParams(draft: ServerDraft, id?: string) {
  const key = serverKey(draft)

  return {
    base_url: draft.address.trim(),
    context_length: parseWindow(draft.window) ?? null,
    name: draft.name.trim(),
    ...serverCertificate(draft),
    ...(id ? { id } : {}),
    ...(key === undefined ? {} : { api_key: key })
  }
}

export function serverTestParams(draft: ServerDraft, id?: string) {
  const key = serverKey(draft)

  return {
    base_url: draft.address.trim(),
    ...serverCertificate(draft),
    ...(id ? { id } : {}),
    ...(key === undefined ? {} : { api_key: key })
  }
}

/** "3 models: a, b, c" with at most a few names. */
export function modelsSummary(models: string[], shown = 4): string {
  const count = `${models.length} ${models.length === 1 ? 'model' : 'models'}`
  const names = models.slice(0, shown).join(', ')
  const more = models.length > shown ? `, and ${models.length - shown} more` : ''

  return `${count}: ${names}${more}.`
}

/** The second line of a saved server's row. */
export function serverSubtitle(provider: Provider): string {
  const server = provider.server

  if (!server) {
    return ''
  }

  return server.has_key ? `${server.base_url} · key saved` : server.base_url
}
