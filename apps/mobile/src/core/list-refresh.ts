/**
 * Which of the daemon's lists a change event makes stale. A turn in a bot's
 * chat sends several events, and reading every list for each one sent the
 * whole catalog again and again over mobile data; now each event reads only
 * what it can change, as the web app's stores do (`apps/web/src/lib/events.ts`).
 */
export type ListPart = 'bots' | 'me' | 'rooms' | 'sections' | 'settings'

export const ALL_LISTS: readonly ListPart[] = ['bots', 'rooms', 'sections', 'settings', 'me']

/** The lists a `*.changed` event can change; none for one whose page reads it itself. */
export function listsFor(type: string): ListPart[] {
  switch (type) {
    // A chat's unread count, preview and place live on its bot too.
    case 'hexbot.sections.changed':
      return ['bots', 'sections']
    case 'hexbot.bots.changed':
      return ['bots']
    // A Discord channel becomes a room.
    case 'hexbot.rooms.changed':
    case 'hexbot.discord.changed':
      return ['rooms']
    case 'hexbot.users.changed':
      return ['me']
    // Each of these pages reads again on its own count (useMobile's counters).
    case 'hexbot.heartbeat.changed':
    case 'hexbot.vault.changed':
    case 'hexbot.voice.changed':
    case 'hexbot.wechat.changed':
    case 'hexbot.memory.user.changed':
    case 'hexbot.computer.changed':
    case 'hexbot.computers.changed':
    case 'hexbot.reactions.changed':
      return []
    // Settings, approvals, plugins, skills, connectors, jobs: what a bot has
    // and what Settings shows, never the chats or rooms.
    default:
      return type.endsWith('.changed') ? ['bots', 'settings'] : []
  }
}
