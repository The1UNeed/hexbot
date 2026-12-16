import type { SearchEntry } from '../../../web/src/lib/search'
import { chatVisuals, sharedFiles } from './chat'
import type { ChatMessage } from './types'

export {
  MESSAGE_LIMIT,
  queryTerms,
  search,
  type SearchDocument,
  type SearchHit,
  type SearchResults
} from '../../../web/src/lib/search'

export function searchEntries(
  messages: ChatMessage[],
  nameOf: (message: ChatMessage) => string
): SearchEntry[] {
  return messages.flatMap(message => {
    if (message.role === 'system') return []
    const tools = message.tools ?? []
    return [
      {
        at: message.createdAt,
        author: nameOf(message),
        files: [
          ...(message.attachments ?? []).map(file => ({ name: file.name })),
          ...(message.role === 'assistant' ? sharedFiles(tools) : [])
        ],
        id: message.id,
        text: message.text,
        visuals: message.role === 'assistant' ? chatVisuals(message.id, tools) : []
      }
    ]
  })
}
