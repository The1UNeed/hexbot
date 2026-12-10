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

export interface ServerDraft {
  address: string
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

export function serverSaveParams(draft: ServerDraft, id?: string) {
  const key = serverKey(draft)

  return {
    base_url: draft.address.trim(),
    context_length: parseWindow(draft.window) ?? null,
    name: draft.name.trim(),
    ...(id ? { id } : {}),
    ...(key === undefined ? {} : { api_key: key })
  }
}

export function serverTestParams(draft: ServerDraft, id?: string) {
  const key = serverKey(draft)

  return {
    base_url: draft.address.trim(),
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
