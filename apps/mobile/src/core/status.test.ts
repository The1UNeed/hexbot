import { describe, expect, it } from 'vitest'

import { emptyChat, emptyTurn, reduceChat } from './chat'
import { waitingStatus } from './status'
import type { ChatTool } from './types'

const tool = (partial: Partial<ChatTool>): ChatTool => ({
  args: undefined,
  detail: '',
  id: 't',
  name: 'terminal',
  status: 'running',
  ...partial
})

describe('waitingStatus', () => {
  it('shows a summary until a newer context report ends it', () => {
    const report = (compacting: boolean, seq: number) => ({
      type: 'session.usage',
      payload: { context: { compacting, seq } }
    })
    const start = reduceChat({ ...emptyChat(), busy: true }, report(true, 4))
    expect(waitingStatus(start).label.verb).toBe('Summarising older messages…')
    const end = reduceChat(start, report(false, 5))
    expect(waitingStatus(reduceChat(end, report(true, 4))).label.verb).toBe('Thinking…')
    expect(waitingStatus({ ...start, turnAt: 1 }).label.verb).toBe('Summarising older messages…')
  })

  it('names a personal computer only during the running step', () => {
    const live = tool({ name: 'computer_use', computerName: 'MacBook' })
    expect(waitingStatus({ ...emptyTurn(), tools: [live] }).label).toEqual({
      verb: 'Computer Use on',
      object: 'MacBook'
    })
    expect(waitingStatus({ ...emptyTurn(), tools: [{ ...live, status: 'ok' }] }).label).toEqual({
      verb: 'Working…'
    })
  })

  it('thinks on send and shows work when opening a busy chat', () => {
    const sending = { ...emptyTurn(), busy: true }
    expect(waitingStatus(sending).label.verb).toBe('Thinking…')
    const reopened = { ...sending, turnAt: 0 }
    expect(waitingStatus(reopened)).toEqual({ label: { verb: 'Working…' }, mood: 'working' })
    expect(waitingStatus({ ...reopened, startedFresh: true }).label.verb).toBe('Thinking…')
  })

  it('thinks before anything happens and works between steps', () => {
    expect(waitingStatus(emptyTurn())).toEqual({ label: { verb: 'Thinking…' }, mood: 'thinking' })
    expect(waitingStatus({ ...emptyTurn(), tools: [tool({ status: 'ok' })] })).toEqual({
      label: { verb: 'Working…' },
      mood: 'working'
    })
    expect(waitingStatus({ ...emptyTurn(), interim: ['On it.'] }).label.verb).toBe('Working…')
  })

  it('names the running step as the web app does, with its face', () => {
    expect(
      waitingStatus({
        ...emptyTurn(),
        tools: [
          tool({
            action: 'open',
            args: { action: 'open', url: 'https://www.taobao.com/' },
            name: 'computer_use'
          })
        ]
      })
    ).toEqual({ label: { object: 'Taobao', verb: 'Opening' }, mood: 'computer' })
    expect(
      waitingStatus({ ...emptyTurn(), tools: [tool({ action: 'notes.md', name: 'read_file' })] })
    ).toEqual({ label: { object: 'notes.md', verb: 'Reading' }, mood: 'reading' })
    // A command is never quoted.
    expect(
      waitingStatus({
        ...emptyTurn(),
        tools: [tool({ action: 'rm -rf ./x', args: { command: 'rm -rf ./x' } })]
      }).label
    ).toEqual({ object: 'a command', verb: 'Running' })
  })

  it('names the bot it asks, and only works while Auto mode checks a step', () => {
    const asking = { ...emptyTurn(), tools: [tool({ action: 'biology', name: 'message_bot' })] }
    expect(waitingStatus(asking, () => 'Biology')).toEqual({
      label: { object: 'Biology', verb: 'Asking' },
      mood: 'listening'
    })
    expect(waitingStatus({ ...asking, checking: 'Checking this step' }).label.verb).toBe('Working…')
    // A question names the bot it asks; one for the user names nobody.
    const question = (args: Record<string, unknown>) =>
      waitingStatus(
        { ...emptyTurn(), tools: [tool({ action: 'Which?', args, name: 'clarify' })] },
        () => 'Biology'
      ).label
    expect(question({ to: '@biology' })).toEqual({ object: 'Biology', verb: 'Asking' })
    expect(question({})).toEqual({ object: 'you', verb: 'Asking' })
    // The owner's handle (`local`) is no bot: the question asks you.
    const forOwner = waitingStatus(
      {
        ...emptyTurn(),
        tools: [tool({ action: 'Which?', args: { to: '@local' }, name: 'clarify' })]
      },
      handle => (handle === 'biology' ? 'Biology' : undefined)
    )
    expect(forOwner.label).toEqual({ object: 'you', verb: 'Asking' })
  })
})
