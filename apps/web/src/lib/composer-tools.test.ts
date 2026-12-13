import { expect, it } from 'vitest'

import { composerTools, insertIntoDraft, toolRequest } from './composer-tools'
import type { PluginsList, SkillInfo } from './types'

it('only offers active tools for the current bot and deduplicates its skills', () => {
  const list = {
    connectors: [
      { name: 'Calendar', bots: ['owl'] },
      { name: 'Location', bots: ['fox'] },
      { name: 'Offline', bots: ['owl'], ready: false },
      { name: 'Mail', bots: ['owl'], waiting_bots: ['owl'] }
    ],
    skills: []
  } as unknown as PluginsList

  const skills = [
    { name: 'Weather', enabled: true },
    { name: 'Travel', enabled: false },
    { name: 'Weather', enabled: true }
  ] as SkillInfo[]

  expect(composerTools('owl', list, skills)).toEqual({ plugins: ['Calendar'], skills: ['Weather'] })
  const request = toolRequest('skills', 'Trip planner')
  const text = 'Help me. ' + request
  expect(insertIntoDraft('Help me.', request)).toEqual({ text, caret: text.length })
  expect(request).toContain('[Trip planner](hexbot:skill/Trip%20planner)')
  expect(toolRequest('plugins', 'Apple Calendar')).toContain('hexbot:plugin/Apple%20Calendar')
})
