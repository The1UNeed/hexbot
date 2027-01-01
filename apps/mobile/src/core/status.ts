import {
  phaseLabel,
  questionFor,
  stepLabel,
  stepMood,
  type StepMood,
  type WorkLabel
} from '../../../web/src/lib/work-label'

import type { ChatState } from './types'

/** The waiting row: what the bot does right now, and the face that goes with it. */
export interface Waiting {
  label: WorkLabel
  mood: StepMood | 'thinking'
}

/**
 * What a running turn reads as while nothing is being written: the running
 * step ("Opening" "Taobao"), else "Thinking…" before anything happened and
 * "Working…" between steps. The words come from the step, with the rules the
 * web app uses (apps/web/src/lib/work-label.ts); a bot it asks is named by
 * `nameOf`. While Auto mode checks a step the row only says the bot works.
 */
export function waitingStatus(
  turn: Pick<ChatState, 'checking' | 'context' | 'interim' | 'startedFresh' | 'tools' | 'turnAt'>,
  nameOf: (handle: string) => string | undefined = handle => handle
): Waiting {
  if (turn.context?.compacting) return { label: phaseLabel('summarising'), mood: 'working' }
  const step = turn.checking ? undefined : turn.tools.findLast(tool => tool.status === 'running')
  if (!step) {
    // Opening mid-turn sets turnAt. An optimistic send has no turn yet.
    const started =
      turn.checking ||
      turn.tools.length ||
      turn.interim.length ||
      (turn.turnAt !== undefined && !turn.startedFresh)
    return started
      ? { label: phaseLabel('working'), mood: 'working' }
      : { label: phaseLabel('thinking'), mood: 'thinking' }
  }
  const label = stepLabel({
    args: step.args,
    computerName: step.computerName,
    name: step.name,
    summary: step.action
  })
  // A question names the bot it asks; one for a person (the owner, say) asks you.
  const object =
    step.name === 'message_bot' && label.object
      ? (nameOf(label.object) ?? label.object)
      : step.name === 'clarify'
        ? questionFor(step.args) && nameOf(questionFor(step.args))
        : undefined
  return {
    label: object ? { ...label, object } : label,
    mood: stepMood({ args: step.args, name: step.name, summary: step.action })
  }
}
