/**
 * A chat's Recent files: what the Files page beside the chat lists, on the
 * desktop and on the phone. It is the files you opened beside the chat on this
 * device and every file in the chat itself (the ones you attached, the ones
 * the bot shared, and the ones it wrote or edited), newest first, once each.
 * Pure, so both apps share it; each remembers its own opened files.
 */

import { baseName, mimeOf } from './media'

/** The bot's tools that change a file; the file they name is one of the chat's. */
export const FILE_TOOLS = new Set(['edit', 'patch', 'write', 'write_file'])

/** The tool a bot calls to hand the user a file; it accepts path or paths. */
export const SHARE_FILE_TOOL = 'hexbot_share_file'

/** How a file came up: you attached it, the bot shared or changed it, or you opened it. */
export type FileSource = 'attached' | 'opened' | 'shared' | 'written'

/** A file the chat holds, or one opened beside it, and when. */
export interface ChatFile {
  /** Milliseconds; 0 when unknown, which sorts it among the oldest. */
  at: number
  name: string
  /** Where the daemon keeps it. */
  path?: string
  /** Absent on a remembered opened file, which is always `opened`. */
  source?: FileSource
  /** An object URL this page still holds; never remembered. */
  url?: string
}

/** One row of the Recent list, as it last came up. */
export interface RecentFile {
  at: number
  mime: string
  name: string
  path?: string
  source: FileSource
  url?: string
}

/** How many files the list holds, and how many opened files each chat remembers. */
export const RECENT_LIMIT = 30

interface ToolLike {
  args?: unknown
  name: string
  status?: string
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value
  }

  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/** A path from the root: `/…` or a Windows drive. */
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/

/**
 * The files a message's tools shared, wrote or edited, in order, once each. A
 * share opens as its chat card does, by the path it names; a write is kept
 * only by absolute path, since a relative one names the file again in
 * another spelling and opens from nowhere.
 */
export function toolFiles(
  tools: readonly ToolLike[] = []
): { path: string; source: 'shared' | 'written' }[] {
  const seen = new Set<string>()

  return tools.flatMap(tool => {
    const shared = tool.name === SHARE_FILE_TOOL

    if (tool.status !== 'ok' || !(shared || FILE_TOOLS.has(tool.name))) {
      return []
    }

    const args = parse(tool.args) as { file_path?: unknown; path?: unknown; paths?: unknown } | null
    const one = typeof args?.path === 'string' ? args.path : args?.file_path
    const paths: unknown[] = shared && Array.isArray(args?.paths) ? args.paths : [one]

    return paths.flatMap(path => {
      if (
        typeof path !== 'string' ||
        !path.trim() ||
        (!shared && !ABSOLUTE.test(path)) ||
        seen.has(path)
      ) {
        return []
      }

      seen.add(path)

      return [{ path, source: shared ? ('shared' as const) : ('written' as const) }]
    })
  })
}

/** Only explicit shares belong in the chat, even when a write came first. */
export const sharedPaths = (tools: readonly ToolLike[] = []) =>
  toolFiles(tools.filter(tool => tool.name === SHARE_FILE_TOOL)).map(file => file.path)

const keyOf = (file: Pick<ChatFile, 'name' | 'path' | 'url'>) => file.path ?? file.url ?? file.name

/**
 * The Recent list: every file once, at the last time it was opened or came up
 * in the chat, newest first. Of two at the same time the later one in `chat`
 * comes first, so a chat read back without times still lists newest first.
 */
export function recentFiles(
  chat: readonly ChatFile[],
  opened: readonly ChatFile[] = [],
  limit = RECENT_LIMIT
): RecentFile[] {
  const byKey = new Map<string, RecentFile & { order: number }>()

  ;[...chat, ...opened.map(file => ({ ...file, source: 'opened' as const }))].forEach((file, order) => {
    if (!file.path && !file.url) {
      return
    }

    const key = keyOf(file)
    const found = byKey.get(key)

    if (found && found.at > file.at) {
      return
    }

    const name = file.name || baseName(key)

    byKey.set(key, {
      at: file.at,
      mime: mimeOf(name),
      name,
      order,
      path: file.path,
      source: file.source ?? 'opened',
      url: file.url
    })
  })

  return [...byKey.values()]
    .sort((a, b) => b.at - a.at || b.order - a.order)
    .slice(0, limit)
    .map(({ order: _order, ...file }) => file)
}

/**
 * A chat's opened files with one more, newest first. Only files the daemon
 * keeps are remembered: an object URL is gone once the page closes.
 */
export function rememberOpened(
  list: readonly ChatFile[],
  file: ChatFile,
  limit = RECENT_LIMIT
): ChatFile[] {
  if (!file.path) {
    return [...list]
  }

  return [
    { at: file.at, name: file.name, path: file.path },
    ...list.filter(item => item.path !== file.path)
  ].slice(0, limit)
}
