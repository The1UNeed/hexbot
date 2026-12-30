export const BOT_SETTINGS_TABS = [
  'profile',
  'face',
  'persona',
  'model',
  'memory',
  'tools',
  'connectors',
  'skills',
  'discord',
  'approvals',
  'heartbeat',
  'jobs',
  'advanced'
] as const

export type BotSettingsTab = (typeof BOT_SETTINGS_TABS)[number]

export const TAB_LABELS: Record<BotSettingsTab, string> = {
  advanced: 'Advanced',
  approvals: 'Approvals',
  connectors: 'Connectors',
  discord: 'Discord',
  face: 'Face',
  heartbeat: 'Heartbeat',
  jobs: 'Scheduled jobs',
  memory: 'Memory',
  model: 'Model',
  persona: 'Soul',
  profile: 'Profile',
  skills: 'Skills',
  tools: 'Tools'
}

const TAB_KEY = 'hexbot.ui.botSettingsTab.'

export function isBotSettingsTab(value: string): value is BotSettingsTab {
  return (BOT_SETTINGS_TABS as readonly string[]).includes(value)
}

/** The tab the window last showed for this bot, or Profile. */
export function rememberedTab(bot: string): BotSettingsTab {
  try {
    const saved = localStorage.getItem(TAB_KEY + bot)

    return saved && isBotSettingsTab(saved) ? saved : 'profile'
  } catch {
    return 'profile'
  }
}

export function rememberTab(bot: string, tab: BotSettingsTab): void {
  try {
    localStorage.setItem(TAB_KEY + bot, tab)
  } catch {
    // Private windows may refuse storage; the default tab is fine.
  }
}
