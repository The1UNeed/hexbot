import type { ReactNode } from 'react'

import type { Message } from '../../lib/types'
import type { WorkLabel } from '../../lib/work-label'

import { ASKING_TOOL, asks, workLabel, workSentence } from './steps'

/** A step still running, other than asking a teammate, which has its own row. */
const stepRunning = (message: Message) =>
  message.toolCalls.some(call => call.status === 'running' && call.name !== ASKING_TOOL)

/**
 * Whether the bot is still at work on this message: it streams, or a step
 * runs after an approval card ended it.
 */
export const isWorking = (message: Message) => message.streaming || stepRunning(message)

/**
 * One status line: the bot's face and what it is doing, in two tones. The
 * specific part ("Taobao" in "Opening Taobao") is drawn stronger than the
 * verb. No bubble behind it, nothing to open, and it does not move; the face
 * beside it does.
 */
export function StatusLine({
  face,
  label,
  name
}: {
  face?: ReactNode
  label: WorkLabel
  name: string
}) {
  return (
    <div
      aria-label={workSentence(name, label)}
      aria-live="polite"
      className="flex h-9 max-w-full items-center gap-2 pr-1 text-[length:var(--text-secondary)] text-muted"
      data-testid="thinking"
      role="status"
    >
      {face}
      <span className="truncate">
        {label.verb}
        {label.object ? <span className="text-foreground/80"> {label.object}</span> : null}
      </span>
    </div>
  )
}

/**
 * The live line at the foot of a running turn. It stays until the whole turn
 * is done: the bot's face, in the mood of its work, and what it is doing
 * right now: "Thinking…", "Opening Taobao", "Searching the web for CER
 * dates", "Typing…". The words come from the running step, never from the
 * model. A page is named by its site and a file by its own name; a command or
 * a script is never quoted. A conversation shows what bots say, not how they
 * got there: the line is gone when the turn is, and the side panel's
 * Computer tab still lists every step.
 */
export function LiveStatus({
  face,
  message,
  name
}: {
  /** The bot's working face; rooms draw their own beside the row and pass none. */
  face?: ReactNode
  message: Message
  name: string
}) {
  // While the bot only waits on a teammate, the ask row under the turn says so.
  if (!stepRunning(message) && asks(message).some(ask => ask.status === 'running')) {
    return null
  }

  return <StatusLine face={face} label={workLabel(message)} name={name} />
}

/**
 * The live status while a turn runs, and nothing after it. `checking` is
 * Auto mode still reviewing a step after an approval card ended the message.
 */
export function WorkStatus({
  checking,
  face,
  message,
  name
}: {
  checking?: string
  face?: ReactNode
  message: Message
  name: string
}) {
  return checking || isWorking(message) ? (
    <LiveStatus face={face} message={message} name={name} />
  ) : null
}
