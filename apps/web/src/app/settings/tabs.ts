export const SETTINGS_TABS = [
  'providers',
  'plugins',
  'vault',
  'computer',
  'network',
  'connect',
  'memory',
  'usage',
  'approvals',
  'voice',
  'notifications',
  'appearance',
  'updates',
  'privacy',
  'about',
  'diagnostics',
  'experimental'
] as const

export type SettingsTab = (typeof SETTINGS_TABS)[number]
