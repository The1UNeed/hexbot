import { useState } from 'react'

import { settingsPageClass } from '../../components/ui/settings-shell'
import type { Bot } from '../../lib/types'
import { useBots } from '../../stores/bots'

import { AdvancedTab } from './advanced'
import { ApprovalsTab } from './approvals'
import { ConnectorsTab } from './connectors'
import { DiscordTab } from './discord'
import { FaceTab } from './face'
import { HeartbeatTab } from './heartbeat'
import { MemoryTab } from './memory'
import { ModelTab } from './model'
import { PersonaTab } from './persona'
import { ProfileTab } from './profile'
import { errorText } from './shared'
import { SkillsTab } from './skills'
import { type BotSettingsTab, TAB_LABELS } from './tabs'
import { ToolsTab } from './tools'
import { WeChatTab } from './wechat'

/** Complete window body; the file route owns the dialog and navigation. */
export function BotSettingsPanel({
  bot,
  connector,
  onDelete,
  tab
}: {
  bot: Bot
  /** Connector id to open in the set-up sheet (from `?connector=`). */
  connector?: string
  onDelete: () => Promise<void>
  tab: BotSettingsTab
}): React.JSX.Element {
  const updateBot = useBots(state => state.update)
  const [error, setError] = useState<string | null>(null)

  const save = async (patch: Parameters<typeof updateBot>[1]) => {
    try {
      setError(null)
      await updateBot(bot.name, patch)
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  return (
    <section aria-label={`${TAB_LABELS[tab]} bot settings`} className={settingsPageClass}>
      {tab === 'profile' && <ProfileTab bot={bot} onSave={save} />}
      {tab === 'face' && <FaceTab bot={bot} onSave={save} />}
      {tab === 'persona' && <PersonaTab bot={bot} onSave={save} />}
      {tab === 'model' && <ModelTab bot={bot} onSave={save} />}
      {tab === 'memory' && <MemoryTab bot={bot} onSave={save} />}
      {tab === 'tools' && <ToolsTab bot={bot} onSave={save} />}
      {tab === 'connectors' && <ConnectorsTab bot={bot} initialConnector={connector} />}
      {tab === 'skills' && <SkillsTab bot={bot} onSave={save} />}
      {tab === 'discord' && <DiscordTab bot={bot} />}
      {tab === 'wechat' && <WeChatTab bot={bot} />}
      {tab === 'approvals' && <ApprovalsTab bot={bot} onSave={save} />}
      {tab === 'heartbeat' && <HeartbeatTab bot={bot} />}
      {tab === 'advanced' && <AdvancedTab bot={bot} onDelete={onDelete} />}
      {error ? (
        <p className="mt-6 text-[length:var(--text-secondary)] text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}

export { DreamingBlock, MemoryEditor, MemoryTab } from './memory'
