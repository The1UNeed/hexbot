import { baseName, mimeOf } from '../../lib/media'
import { sharedPaths } from '../../lib/recent-files'
import type { Message } from '../../lib/types'

/** A file to open beside the chat: the daemon's path for it, or an object URL this page holds. */
export interface FileTarget {
  mime: string
  name: string
  path?: string
  url?: string
}

export { mimeOf }

export { SHARE_FILE_TOOL } from '../../lib/recent-files'

/**
 * The files the bot shared in a message, once each, in the order it shared
 * them. Files it only wrote or edited along the way stay out of the chat.
 */
export function filesOf(message: Pick<Message, 'toolCalls'>): FileTarget[] {
  return sharedPaths(message.toolCalls).map(path => {
    const name = baseName(path)

    return { mime: mimeOf(name), name, path }
  })
}
