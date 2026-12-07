import { describe, expect, it } from 'vitest'

import { listsFor } from './list-refresh'

describe('the lists a change reads again', () => {
  it('reads a chat change as its bot and the sections, and a room change as the rooms', () => {
    expect(listsFor('hexbot.sections.changed')).toEqual(['bots', 'sections'])
    expect(listsFor('hexbot.bots.changed')).toEqual(['bots'])
    expect(listsFor('hexbot.rooms.changed')).toEqual(['rooms'])
    expect(listsFor('hexbot.discord.changed')).toEqual(['rooms'])
    expect(listsFor('hexbot.users.changed')).toEqual(['me'])
  })
  it('reads nothing for a change a page reads itself, or that is no change', () => {
    for (const type of [
      'hexbot.vault.changed',
      'hexbot.voice.changed',
      'hexbot.heartbeat.changed',
      'hexbot.reactions.changed',
      'hexbot.rooms.event',
      'message.complete'
    ])
      expect(listsFor(type)).toEqual([])
  })
  it('reads bots and settings for the rest, never the chats or rooms', () => {
    for (const type of ['hexbot.settings.changed', 'hexbot.plugins.changed', 'hexbot.jobs.changed'])
      expect(listsFor(type)).toEqual(['bots', 'settings'])
  })
})
