import type { PluginForm } from './types'

export const VERBS: Record<PluginForm['action'], string> = {
  disable: 'Turn off',
  enable: 'Turn on',
  install: 'Install',
  setup: 'Connect'
}

export const DONE: Record<PluginForm['action'], string> = {
  disable: 'Off',
  enable: 'On',
  install: 'Installed',
  setup: 'Saved'
}

/** Keep the card's order even after a bot is deselected and added back. */
export function pluginSelection(form: PluginForm, excluded: string[]) {
  const bots = form.bots?.map(bot => bot.name).filter(name => !excluded.includes(name))
  const verb = VERBS[form.action]

  return {
    answer: bots ? { bots } : {},
    empty: bots?.length === 0,
    submit: bots ? `${verb} for ${bots.length} ${bots.length === 1 ? 'bot' : 'bots'}` : verb
  }
}

export const toggleBot = (excluded: string[], name: string) =>
  excluded.includes(name) ? excluded.filter(bot => bot !== name) : [...excluded, name]
