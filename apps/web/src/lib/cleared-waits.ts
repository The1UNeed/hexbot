import type { Bot } from './types'

/**
 * Cards can settle while a bot list is on its way. Apply those endings to the
 * displayed list and that read only. A later read may have a new question.
 */
export class ClearedWaits {
  private sessions = new Map<string, string | undefined>()

  add(sessionId: string, sectionId?: string) {
    this.sessions.set(sessionId, sectionId ?? this.sessions.get(sessionId))
  }

  resume(sessionId: string) {
    this.sessions.delete(sessionId)
  }

  apply = (bot: Bot): Bot => {
    const detail = bot.status_detail

    if (bot.status !== 'needs_you' || !detail) {
      return bot
    }

    const cleared = detail.session_id
      ? this.sessions.has(detail.session_id)
      : detail.section_id && [...this.sessions.values()].includes(detail.section_id)

    return cleared ? { ...bot, status: 'idle', status_detail: null } : bot
  }
}
