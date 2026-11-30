import { baseName } from '../../../web/src/lib/media'
import { type ChatFile, toolFiles } from '../../../web/src/lib/recent-files'
import type { ChatMessage } from './types'

/**
 * Every file a chat's messages hold, for its Recent files: the ones you
 * attached, the ones the bot showed, and the ones it shared or changed.
 */
export function chatFiles(messages: readonly ChatMessage[]): ChatFile[] {
  return messages.flatMap(message => {
    const at = message.createdAt ?? 0

    return [
      ...(message.attachments ?? []).flatMap(item =>
        item.path
          ? [
              {
                at,
                name: item.name,
                path: item.path,
                source: message.role === 'user' ? ('attached' as const) : ('shared' as const)
              }
            ]
          : []
      ),
      ...toolFiles(message.tools).map(({ path, source }) => ({
        at,
        name: baseName(path),
        path,
        source
      }))
    ]
  })
}
