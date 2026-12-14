import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import type { Bot, BotTool } from '../../lib/types'
import { SharedFolders } from '../settings/devices'

import { Group, Heading, Row, type SaveBot } from './shared'

interface ToolRow {
  description: string
  key: BotTool
  label: string
  note?: string
}

export const TOOL_GROUPS: { rows: ToolRow[]; title: string }[] = [
  {
    rows: [
      {
        description:
          'Run commands in each of its environments. On the computer Hexbot runs on they run in a sandbox, and leaving it is checked first, except in Bypass. If Hexbot runs on Windows, commands on that computer run only in Bypass.',
        key: 'terminal',
        label: 'Terminal'
      },
      {
        description: 'Read, write and search files in the workspace.',
        key: 'files',
        label: 'Files'
      }
    ],
    title: 'Workspace'
  },
  {
    rows: [
      { description: 'Look at images you attach.', key: 'vision', label: 'Vision' },
      {
        description: 'Speak replies with the built-in voice.',
        key: 'voice',
        label: 'Voice'
      }
    ],
    title: 'Senses'
  },
  {
    rows: [
      {
        description: 'Ask your other bots what they know about you and your work.',
        key: 'message_bots',
        label: 'Message other bots'
      },
      { description: 'Hand a subtask to a copy of itself.', key: 'delegate', label: 'Delegate' },
      {
        description: 'Create reminders and recurring jobs.',
        key: 'scheduling',
        label: 'Scheduling'
      }
    ],
    title: 'Working with others'
  }
]

export function ToolsTab({ bot, onSave }: { bot: Bot; onSave: SaveBot }) {
  const tools = Array.isArray(bot.tools) ? bot.tools : []
  const available = bot.available_tools

  const groups = TOOL_GROUPS.map(group => ({
    ...group,
    rows: available ? group.rows.filter(row => available.includes(row.key)) : group.rows
    // The working directory stays even if neither tool is set up.
  })).filter(group => group.rows.length > 0 || group.title === 'Workspace')

  const toggle = (key: BotTool, checked: boolean) =>
    void onSave({ tools: checked ? [...tools, key] : tools.filter(tool => tool !== key) })

  return (
    <div>
      <Heading description="What this bot can do here and with your other bots. The computers it works on are in Settings, Devices; Computer Use is a plugin, in Settings, Plugins.">
        Tools
      </Heading>
      <div className="space-y-8">
        <SharedFolders bot={bot.name} />
        {groups.map(group => (
          <Group key={group.title} title={group.title}>
            {group.rows.map(row => (
              <Row
                control={
                  <Switch
                    aria-label={row.label}
                    checked={tools.includes(row.key)}
                    onCheckedChange={checked => toggle(row.key, checked)}
                  />
                }
                description={row.description}
                key={row.key}
                title={
                  <span className="flex items-baseline gap-2">
                    {row.label}
                    {row.note ? (
                      <span className="text-[length:var(--text-meta)] text-muted">{row.note}</span>
                    ) : null}
                  </span>
                }
              />
            ))}
            {group.title === 'Workspace' ? <WorkdirRow bot={bot} onSave={onSave} /> : null}
          </Group>
        ))}
      </div>
    </div>
  )
}

/** Where this bot's terminal and files start. */
function WorkdirRow({ bot, onSave }: { bot: Bot; onSave: SaveBot }) {
  const [editingDir, setEditingDir] = useState(false)
  const [dir, setDir] = useState(bot.workdir ?? '')
  useEffect(() => setDir(bot.workdir ?? ''), [bot.workdir])

  return (
    <Row
      control={
        editingDir ? (
          <>
            <Button
              onClick={() => {
                setEditingDir(false)
                void onSave({ workdir: dir.trim() || null })
              }}
              size="sm"
              variant="primary"
            >
              Save
            </Button>
            <Button
              onClick={() => {
                setDir(bot.workdir ?? '')
                setEditingDir(false)
              }}
              size="sm"
              variant="ghost"
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button onClick={() => setEditingDir(true)} size="sm">
            Change
          </Button>
        )
      }
      description={
        editingDir ? (
          <Input
            aria-label="Working directory"
            autoFocus
            className="mt-1.5 h-[32px] font-mono text-[length:var(--text-secondary)]"
            onChange={event => setDir(event.target.value)}
            placeholder="Deployment workspace"
            value={dir}
          />
        ) : (
          <span className="font-mono">{bot.workdir || 'Deployment workspace'}</span>
        )
      }
      title="Working directory"
    />
  )
}
