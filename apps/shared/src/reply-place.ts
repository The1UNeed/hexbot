/**
 * Where a reply that starts now goes among `messages`: right before the next
 * message you sent after the one it answers, else at the end. History keeps it
 * there, so a reply that starts after you sent another message never moves.
 * `inputId` names the message it answers, on a daemon that says.
 */
export function replyPlace(
  messages: readonly { inputId?: string; role: string }[],
  inputId: unknown
): number {
  const asked =
    typeof inputId === 'string' && inputId
      ? messages.findIndex(message => message.role === 'user' && message.inputId === inputId)
      : -1

  const next =
    asked < 0 ? -1 : messages.findIndex((message, index) => index > asked && message.role === 'user')

  return next < 0 ? messages.length : next
}
