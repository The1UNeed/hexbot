import { oneChat, sectionsActions } from '../stores/sections'
import { type LastSection, uiActions } from '../stores/ui'

import type { Bot } from './types'

/** Return to the last bot, then one with a chat, then the first on the list. */
export function landingBot(bots: Bot[]): Bot | undefined {
  const last = uiActions().lastSection

  return (
    bots.find(bot => bot.name === last?.bot) ??
    bots.find(bot => bot.sections_recent.length) ??
    bots[0]
  )
}

/**
 * Open the chat the daemon names, never the section remembered here,
 * which the upgrade may have deleted or recovery set aside. An older daemon
 * names no chat, so there the section they were in stays theirs. Null when
 * there are no bots yet, or when an older daemon asked which section to
 * continue and the user picked none.
 */
export async function landingSection(
  bots: Bot[],
  current: () => boolean = () => true
): Promise<LastSection | null> {
  const bot = landingBot(bots)

  if (!bot || !current()) {
    return null
  }

  const last = uiActions().lastSection

  if (last?.bot === bot.name && !(await oneChat())) {
    return current() ? last : null
  }

  if (!current()) {
    return null
  }

  const section = await sectionsActions().chat(bot.name, current)

  return current() && section ? { bot: bot.name, section: section.id } : null
}
