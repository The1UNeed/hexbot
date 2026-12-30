import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import {
  BookOpen,
  Brain,
  Cpu,
  HeartPulse,
  MessageCircle,
  MessagesSquare,
  Plug,
  ShieldCheck,
  SlidersHorizontal,
  Smile,
  Sparkles,
  UserRound,
  Wrench
} from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'

import { AppShell } from '../app/app-shell'
import {
  type BotSettingsTab,
  isBotSettingsTab,
  rememberTab,
  TAB_LABELS
} from '../app/bot-settings/tabs'
import { Avatar, useReducedMotion } from '../components/ui/avatar'
import {
  SettingsShell,
  type SettingsTabGroup,
  type SettingsTabItem
} from '../components/ui/settings-shell'
import { botFace } from '../lib/avatar-builder'
import { landingSection } from '../lib/landing-section'
import type { Bot } from '../lib/types'
import { useChatSelection } from '../lib/use-chat-selection'
import { botMissing, selectBotList, useBots } from '../stores/bots'
import { sectionsActions } from '../stores/sections'
import { useSettings } from '../stores/settings'
import { uiActions } from '../stores/ui'

const BotSettingsPanel = lazy(() =>
  import('../app/bot-settings').then(module => ({ default: module.BotSettingsPanel }))
)

export const Route = createFileRoute('/b/$bot/settings/$tab')({
  // A removed tab, such as Sections from before chats, opens Profile.
  beforeLoad: ({ params }) => {
    if (!isBotSettingsTab(params.tab)) {
      throw redirect({
        params: { bot: params.bot, tab: 'profile' },
        replace: true,
        to: '/b/$bot/settings/$tab'
      })
    }
  },
  component: BotSettingsDialog,
  validateSearch: (search: Record<string, unknown>): { connector?: string } =>
    typeof search.connector === 'string' && search.connector ? { connector: search.connector } : {}
})

const ICONS: Record<BotSettingsTab, SettingsTabItem['icon']> = {
  advanced: SlidersHorizontal,
  approvals: ShieldCheck,
  connectors: Plug,
  discord: MessagesSquare,
  wechat: MessageCircle,
  face: Smile,
  heartbeat: HeartPulse,
  memory: Brain,
  model: Cpu,
  persona: Sparkles,
  profile: UserRound,
  skills: BookOpen,
  tools: Wrench
}

const GROUPS: { ids: BotSettingsTab[]; label?: string }[] = [
  { ids: ['profile', 'face', 'persona', 'model'] },
  { ids: ['memory', 'tools', 'connectors', 'skills', 'discord', 'wechat'], label: 'Abilities' },
  { ids: ['approvals', 'heartbeat', 'advanced'], label: 'Manage' }
]

/**
 * Every bot has a heartbeat, on a daemon that has one. Discord and WeChat show
 * once they are on for the bot in Plugins; Discord also on a daemon from before
 * that.
 */
function tabsFor(shows: Partial<Record<BotSettingsTab, boolean>>): SettingsTabGroup<BotSettingsTab>[] {
  return GROUPS.map(group => ({
    items: group.ids
      .filter(id => shows[id] !== false)
      .map(id => ({ icon: ICONS[id], id, label: TAB_LABELS[id] })),
    label: group.label
  }))
}

function BotSettingsDialog() {
  const { bot: botName, tab } = Route.useParams()
  const { connector } = Route.useSearch()
  const navigate = useNavigate()
  const reducedMotion = useReducedMotion()
  // The roster can drop the bot before the delete reply or the next chat arrives.
  const [deleting, setDeleting] = useState<Bot | null>(null)
  const listed = useBots(state => state.byName[botName])
  const leaving = deleting?.name === botName
  const bot = listed ?? (leaving && tab === 'advanced' ? deleting : undefined)
  const loaded = useBots(state => state.loaded)
  const gone = useBots(state => botMissing(state, botName))
  const refresh = useBots(state => state.refresh)
  const { startSelection } = useChatSelection()
  const [closeError, setCloseError] = useState<string | null>(null)
  useEffect(() => {
    if (!loaded) {
      void refresh()
    }
  }, [loaded, refresh])
  useEffect(() => {
    if (isBotSettingsTab(tab)) {
      rememberTab(botName, tab)
    }
  }, [botName, tab])

  const remove = async () => {
    if (!listed || deleting) {
      return
    }

    const current = startSelection()
    setDeleting(listed)
    setCloseError(null)

    try {
      await useBots.getState().remove(botName)
      // Going through Home with no remembered chat would show setup while it
      // reads the roster again. Resolve the destination under the dialog.
      const bots = selectBotList(useBots.getState())
      const next = await landingSection(bots, current)

      if (!current() || (!next && bots.length > 0)) {
        setDeleting(null)

        return
      }

      const options = { replace: true, viewTransition: !reducedMotion }

      if (next) {
        await navigate({ ...options, params: next, to: '/b/$bot/s/$section' })
      } else {
        await navigate({ ...options, to: '/' })
      }
    } catch (error) {
      setDeleting(null)

      if (!current()) {
        return
      }

      if (botMissing(useBots.getState(), botName)) {
        setCloseError(error instanceof Error ? error.message : String(error))
      } else {
        throw error
      }
    }
  }

  const close = async () => {
    const current = startSelection()
    const missing = () => botMissing(useBots.getState(), botName)

    const exitMissing = () => {
      if (!current() || !missing()) {
        return false
      }

      // Home restores the remembered chat. Forget only this deleted bot's pick.
      if (uiActions().lastSection?.bot === botName) {
        uiActions().setLastSection(null)
      }

      void navigate({ to: '/' })

      return true
    }

    setCloseError(null)

    if (exitMissing()) {
      return
    }

    // Without a roster this bot may or may not exist: look nothing up and
    // forget nothing. Home restores the remembered chat, which checks itself.
    if (!useBots.getState().byName[botName] && !missing()) {
      void navigate({ to: '/' })

      return
    }

    try {
      const section = await sectionsActions().chat(botName, () => current() && !missing())

      if (current() && !exitMissing() && section) {
        void navigate({ params: { bot: botName, section: section.id }, to: '/b/$bot/s/$section' })
      }
    } catch (error) {
      if (current() && !exitMissing()) {
        setCloseError(error instanceof Error ? error.message : String(error))
      }
    }
  }

  // A daemon from before the heartbeat sends no heartbeat setting.
  const heartbeat = useSettings(state => state.settings?.heartbeat_enabled !== undefined)
  const current = isBotSettingsTab(tab) && (tab !== 'heartbeat' || heartbeat) ? tab : 'profile'

  const name = bot?.display_name || botName

  return (
    <>
      <AppShell />
      <SettingsShell
        closeLabel="Close bot settings"
        current={current}
        header={
          <div className="mr-2 flex shrink-0 items-center gap-2.5 @min-[600px]:mr-0 @min-[600px]:mb-4 @min-[600px]:px-3 @min-[600px]:pt-2">
            {bot ? <Avatar {...botFace(bot)} name={name} size="md" /> : null}
            <span className="min-w-0">
              <span className="block truncate text-[length:var(--text-body)] font-semibold whitespace-pre">
                {name}
              </span>
              <span className="hidden text-[length:var(--text-meta)] text-muted @min-[600px]:block">
                Bot settings
              </span>
            </span>
          </div>
        }
        label={`${name} bot settings`}
        navLabel="Bot settings tabs"
        onClose={() => !leaving && void close()}
        onSelect={item =>
          !leaving &&
          void navigate({ params: { bot: botName, tab: item }, to: '/b/$bot/settings/$tab' })
        }
        tabs={tabsFor({
          discord: bot?.discord !== false,
          heartbeat,
          wechat: bot?.wechat === true
        })}
      >
        {closeError ? (
          <p className="px-6 pt-4 text-danger" role="alert">
            {closeError}
          </p>
        ) : null}
        {bot ? (
          <Suspense fallback={<p className="p-10 text-muted">Loading…</p>}>
            <BotSettingsPanel
              bot={bot}
              connector={connector}
              key={botName}
              onDelete={remove}
              tab={current}
            />
          </Suspense>
        ) : (
          <p className="p-10 text-muted">{gone ? 'This bot no longer exists.' : 'Loading…'}</p>
        )}
      </SettingsShell>
    </>
  )
}
