import { MessageSquareText, Reply, X } from 'lucide-react'

import { type FileComment, fileCommentsActions } from '../../stores/file-comments'
import { useVisuals, visualsActions } from '../../stores/visuals'

const rowClass =
  'hex-glass hex-bubble flex items-center gap-2 rounded-[16px] py-1.5 pr-1.5 pl-2.5'

function RemoveButton({ chat, id, label }: { chat: string; id: string; label: string }) {
  return (
    <button
      aria-label={label}
      className="hex-focus grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-foreground/[0.06] hover:text-foreground"
      onClick={() => fileCommentsActions().remove(chat, id)}
      type="button"
    >
      <X size={13} />
    </button>
  )
}

/**
 * What waits to go with the next message, above the composer: words quoted
 * from the chat, and comments on files. A comment names its file and what it
 * is about; tapping one shows the file's tab.
 */
export function CommentChips({ chat, comments }: { chat: string; comments: FileComment[] }) {
  const tabs = useVisuals(state => state.tabs)
  const quotes = comments.filter(comment => comment.message)
  const onFiles = comments.filter(comment => !comment.message)

  return (
    <ul aria-label="For the next message" className="mb-2 flex flex-col gap-1.5">
      {quotes.map(quote => (
        <li className={rowClass} data-testid="quote-chip" key={quote.id}>
          <Reply aria-hidden className="shrink-0 text-muted" size={15} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[length:var(--text-meta)] font-medium text-muted">
              {quote.name}
            </span>
            <span className="block truncate text-[length:var(--text-secondary)] text-foreground">
              {quote.quote}
            </span>
          </span>
          <RemoveButton chat={chat} id={quote.id} label={`Remove quote from ${quote.name}`} />
        </li>
      ))}
      {onFiles.map((comment, index) => {
        const toolId = tabs.find(tab => tab.toolId === comment.tab)?.toolId

        const about = [comment.where, comment.quote ? `“${comment.quote}”` : '']
          .filter(Boolean)
          .join(' · ')

        return (
          <li className={rowClass} key={comment.id}>
            <span
              aria-hidden
              className="grid size-5 shrink-0 place-items-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent tabular-nums"
            >
              {index + 1}
            </span>
            <button
              className="hex-focus min-w-0 flex-1 rounded-[8px] text-left disabled:cursor-default"
              disabled={!toolId}
              onClick={() => toolId && visualsActions().activate(toolId)}
              title={toolId ? `Show ${comment.name}` : undefined}
              type="button"
            >
              <span className="flex min-w-0 items-center gap-1.5 text-[length:var(--text-meta)] text-muted">
                <MessageSquareText className="shrink-0" size={12} />
                <span className="shrink-0 font-medium text-foreground/80">{comment.name}</span>
                {about ? <span className="truncate">{about}</span> : null}
              </span>
              <span className="block truncate text-[length:var(--text-secondary)] text-foreground">
                {comment.note}
              </span>
            </button>
            <RemoveButton chat={chat} id={comment.id} label={`Remove comment ${index + 1}`} />
          </li>
        )
      })}
    </ul>
  )
}
