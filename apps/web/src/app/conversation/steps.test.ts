import { describe, expect, it } from 'vitest'

import type { Connector, Message, ToolCall } from '../../lib/types'
import type { Bot } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useConnectors } from '../../stores/connectors'

import {
  activityLabel,
  liveMood,
  liveMoodsOf,
  runningLabel,
  toolLabel,
  workLabel,
  workspaceLabel
} from './steps'

const call = (partial: Partial<ToolCall>): ToolCall => ({
  args: null,
  durationS: null,
  name: 'terminal',
  result: null,
  startedAt: 0,
  status: 'ok',
  toolId: partial.name ?? 'tool',
  ...partial
})

const message = (partial: Partial<Message>): Message => ({
  attachments: [],
  createdAt: 0,
  id: 'm',
  role: 'assistant',
  streaming: true,
  text: '',
  toolCalls: [],
  ...partial
})

describe('toolLabel', () => {
  it('phrases known tools with their preview', () => {
    expect(toolLabel(call({ name: 'web_search', status: 'running', summary: 'weather' }))).toBe(
      'Searching the web for weather'
    )
    expect(toolLabel(call({ name: 'web_search', summary: 'weather' }))).toBe(
      'Searched the web for weather'
    )
    expect(toolLabel(call({ name: 'terminal', summary: 'date' }), 'live')).toBe('Running date')
    // Room members get no preview of another person's bot.
    expect(toolLabel(call({ name: 'terminal' }), 'live')).toBe('Running a command')
    expect(toolLabel(call({ name: 'read_file' }))).toBe('Read a file')
    expect(toolLabel(call({ name: 'web_search' }))).toBe('Searched the web')
    expect(toolLabel(call({ name: 'ls', status: 'running', summary: 'src' }))).toBe(
      'Listing files in src'
    )
    expect(toolLabel(call({ name: 'ls', summary: 'src' }))).toBe('Listed files in src')
    expect(toolLabel(call({ name: 'ls' }))).toBe('Listed files')
  })

  it('drops the preview for tools where it is noise', () => {
    expect(toolLabel(call({ name: 'memory', summary: '+: "</think><tool_call>"' }))).toBe(
      'Updated memory'
    )
  })

  it('falls back to the tool name', () => {
    expect(toolLabel(call({ name: 'mcp_calendar_list', status: 'running' }))).toBe(
      'Connecting to Calendar'
    )
    expect(toolLabel(call({ name: 'mcp_calendar_list' }))).toBe('Used Calendar')
  })

  it('truncates long previews', () => {
    const summary = 'x'.repeat(80)
    expect(toolLabel(call({ name: 'read_file', summary }))).toBe(`Read ${'x'.repeat(59)}…`)
  })
})

describe('runningLabel', () => {
  it('names the running tool and nothing else', () => {
    expect(runningLabel(message({}))).toBeUndefined()
    expect(runningLabel(message({ text: 'Sure' }))).toBeUndefined()
    expect(
      runningLabel(
        message({
          text: 'Sure',
          toolCalls: [
            call({ name: 'read_file', summary: 'a.txt' }),
            call({ name: 'web_search', status: 'running', summary: 'x' })
          ]
        })
      )
    ).toBe('Searching the web for x')
  })
})

describe('activityLabel', () => {
  it('names the bot a question asks; a question for a person, the owner too, asks you', () => {
    useBots.setState({ byName: { biology: { display_name: 'Biology', name: 'biology' } as Bot } })

    const asking = (to: string) =>
      call({ args: { question: 'Which?', to }, name: 'clarify', status: 'running' })

    expect(activityLabel(asking('@Biology'), 'Scout')).toBe('Scout is asking Biology something')
    expect(activityLabel(asking('@local'), 'Scout')).not.toContain('local')
    expect(workLabel(message({ streaming: true, toolCalls: [asking('@biology')] }))).toEqual({
      object: 'Biology',
      verb: 'Asking'
    })
    expect(workLabel(message({ streaming: true, toolCalls: [asking('@local')] }))).toEqual({
      object: 'you',
      verb: 'Asking'
    })
    useBots.setState({ byName: {} })
  })

  it('says what the bot is doing in plain words, never the command or query', () => {
    expect(activityLabel(call({ name: 'web_search', summary: 'apple' }), 'Scout')).toBe(
      'Scout is searching the web'
    )
    expect(activityLabel(call({ name: 'terminal', summary: 'rm -rf build' }), 'Scout')).toBe(
      'Scout is running a command'
    )
    expect(activityLabel(call({ name: 'mcp_github_create_issue' }), 'Scout')).toBe(
      'Connecting to GitHub'
    )
    expect(activityLabel(call({ name: 'mcp_linear_list_issues' }), 'Scout')).toBe(
      'Connecting to Linear'
    )
    // A loaded server whose name has an underscore is read whole.
    useConnectors.setState({
      byBot: { scout: [{ mcp: { name: 'project_tools' }, name: 'project_tools' } as Connector] }
    })
    expect(activityLabel(call({ name: 'mcp_project_tools_search' }), 'Scout')).toBe(
      'Connecting to Project tools'
    )
    expect(activityLabel(call({ name: 'mcp__project_tools__search' }), 'Scout')).toBe(
      'Connecting to Project tools'
    )
    expect(toolLabel(call({ name: 'codemode' }))).toBe('Ran code')
    expect(toolLabel(call({ name: 'codemode', status: 'running' }))).toBe('Running code')
    useConnectors.setState({ byBot: {} })
    expect(activityLabel(call({ name: 'weather_lookup' }), 'Scout')).toBe(
      'Scout is using weather lookup'
    )
  })
})
describe('liveMood', () => {
  it('follows a whole turn and returns to idle once streaming ends', () => {
    const turn = message({})
    expect(liveMood(turn)).toBe('thinking')
    expect(
      liveMood({ ...turn, toolCalls: [call({ name: 'web_search', status: 'running' })] })
    ).toBe('searching')
    expect(liveMood({ ...turn, toolCalls: [call({ name: 'web_search', status: 'ok' })] })).toBe(
      'working'
    )
    expect(
      liveMood({ ...turn, toolCalls: [call({ name: 'computer_use', status: 'running' })] })
    ).toBe('computer')
    expect(liveMood({ ...turn, text: 'Here is the result.' })).toBe('writing')
    expect(liveMood({ ...turn, text: 'Here is the result.', streaming: false })).toBeUndefined()
  })

  it('shows work during approval checking, provider waits and delegation', () => {
    expect(liveMood(message({ checking: 'Checking this step' }))).toBe('working')
    expect(liveMood(message({ activity: 'Waiting on the provider' }))).toBe('working')
    expect(liveMood(message({ toolCalls: [call({ name: 'ask_bot', status: 'running' })] }))).toBe(
      'working'
    )
    expect(
      liveMood(
        message({
          toolCalls: [call({ name: 'terminal', status: 'running' })],
          text: 'Earlier text'
        })
      )
    ).toBe('working')
  })
})

describe('liveMoodsOf', () => {
  it('gives each section the face of the reply streaming in it, and nothing else', () => {
    const transcript = (
      sectionId: string,
      messages: Message[],
      streamingMessageId: null | string
    ) => ({
      messages,
      sectionId,
      streamingMessageId
    })

    expect(
      liveMoodsOf({
        a: transcript('one', [message({ id: 'r', text: 'Hello' })], 'r'),
        b: transcript('two', [message({ id: 'r', streaming: false, text: 'Done' })], null),
        c: transcript(
          'three',
          [message({ id: 'old', streaming: false }), message({ id: 'new' })],
          'new'
        )
      })
    ).toEqual({ one: 'writing', three: 'thinking' })
  })
})

describe('steps for the Google and Microsoft tools', () => {
  it('words each action as what the bot did, never as a tool name', () => {
    const step = (name: string, summary: string, status: ToolCall['status'] = 'ok') =>
      call({ name, status, summary })

    expect(toolLabel(step('hexbot_calendar', 'list', 'running'))).toBe('Checking the calendar')
    expect(toolLabel(step('hexbot_calendar', 'create'))).toBe('Added an event')
    expect(toolLabel(step('hexbot_tasks', 'update'))).toBe('Updated a task')
    expect(toolLabel(step('hexbot_drive', 'download'))).toBe('Downloaded a file')
    expect(toolLabel(step('hexbot_documents', 'append'))).toBe('Added to a document')
    expect(toolLabel(step('hexbot_spreadsheets', 'write', 'running'))).toBe(
      'Writing to a spreadsheet'
    )
    expect(toolLabel(step('hexbot_presentations', 'add'))).toBe('Added slides')
    expect(activityLabel(step('hexbot_documents', 'read', 'running'), 'Owl')).toBe(
      'Owl is reading a document'
    )
    // Mail keeps its own words.
    expect(toolLabel(step('hexbot_mail', 'search'))).toBe('Searched email')
  })

  it('falls back to a plain phrase for an action a newer daemon adds', () => {
    expect(workspaceLabel('hexbot_calendar', 'respond', 'done')).toBe('Used the calendar')
    expect(workspaceLabel('hexbot_drive', undefined, 'live')).toBe('Working with your files')
    expect(workspaceLabel('web_search', 'list', 'done')).toBeNull()
  })
})
