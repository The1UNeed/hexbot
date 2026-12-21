import { baseName, mediaKind, mediaOf, mimeOf, toolImageSize } from '../../lib/media'
import { sharedPaths } from '../../lib/recent-files'
import type { Attachment, Message } from '../../lib/types'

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

/** Shared files and generated media produced by a bot reply. */
export function sharedAttachments(message: Message): Attachment[] {
  if (message.role !== 'assistant') {
    return []
  }

  const shared = filesOf(message)

  return [
    ...shared.map(file => ({
      dimensions: toolImageSize(message.toolCalls, file.path!),
      id: file.path!,
      kind: mediaKind(file.mime, file.name),
      mime: file.mime,
      name: file.name,
      path: file.path
    })),
    // A file the bot made and then shared shows once.
    ...mediaOf(message.toolCalls)
      .filter(file => !shared.some(entry => entry.path === file.path))
      .map(file => ({ dimensions: toolImageSize(message.toolCalls, file.path), id: file.path, ...file }))
  ]
}
