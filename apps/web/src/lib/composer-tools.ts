import { canGive, pluginRows } from './plugin-rows'
import type { PluginsList, SkillInfo } from './types'
import { withSpoken } from './voice'

export interface ComposerTools {
  plugins: string[]
  skills: string[]
}

/** Use the bot's resolved skills, including those bundled with a plugin.
 * Never turn anything on just because a message mentions it. */
export function composerTools(bot: string, list: PluginsList, skills: SkillInfo[]): ComposerTools {
  const plugins = pluginRows(list).filter(
    item =>
      (item.kind === 'connector' || item.server) &&
      item.bots.includes(bot) &&
      !item.waiting_bots?.includes(bot) &&
      canGive(item, bot)
  )

  const sorted = (names: string[]) => [...new Set(names)].sort((a, b) => a.localeCompare(b))

  return {
    plugins: sorted(plugins.map(p => p.name)),
    skills: sorted(skills.filter(s => s.enabled).map(s => s.name))
  }
}

/** A visible request in the ordinary message, using Hexbot's clickable tags. */
export function toolRequest(kind: keyof ComposerTools, name: string): string {
  const type = kind === 'skills' ? 'skill' : 'plugin'
  const label = name.replace(/[\\[\]]/g, '\\$&')

  return `Use the [${label}](hexbot:${type}/${encodeURIComponent(name)}) ${type}. `
}

/** Keep the separator after a tool request so the next word starts cleanly. */
export function insertIntoDraft(text: string, words: string, start?: number, end?: number) {
  const next = withSpoken(text, words, start, end)

  if (words.endsWith(' ') && next.caret === next.text.length) {
    return { text: next.text + ' ', caret: next.caret + 1 }
  }

  return next
}
