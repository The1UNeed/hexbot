import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import {
  Activity,
  Bell,
  Brain,
  Download,
  FlaskConical,
  Gauge,
  Globe,
  Info,
  KeyRound,
  LockKeyhole,
  Mic,
  Monitor,
  Puzzle,
  ShieldCheck,
  ShieldEllipsis,
  Smartphone,
  SunMoon
} from 'lucide-react'
import { lazy, Suspense } from 'react'

import { AppShell } from '../app/app-shell'
import { SETTINGS_TABS, type SettingsTab } from '../app/settings/tabs'
import {
  SettingsShell,
  type SettingsTabGroup,
  type SettingsTabItem
} from '../components/ui/settings-shell'
import { useMe } from '../stores/me'
import { useVoiceInstalled } from '../stores/voice'

const SettingsPanel = lazy(() =>
  import('../app/settings').then(module => ({ default: module.SettingsPanel }))
)

export const Route = createFileRoute('/settings/$tab')({
  // Old links, such as the Users tab, land on the first tab; Passwords is the Vault now.
  beforeLoad: ({ params }) => {
    if (params.tab === 'devices') {
      throw redirect({ params: { tab: 'computer' }, replace: true, to: '/settings/$tab' })
    }

    if (params.tab === 'passwords') {
      throw redirect({ params: { tab: 'vault' }, replace: true, to: '/settings/$tab' })
    }

    if (!SETTINGS_TABS.includes(params.tab as SettingsTab)) {
      throw redirect({ params: { tab: 'providers' }, replace: true, to: '/settings/$tab' })
    }
  },
  component: SettingsDialog
})

const ITEMS: Record<SettingsTab, SettingsTabItem<SettingsTab>> = {
  about: { icon: Info, id: 'about', label: 'About' },
  appearance: { icon: SunMoon, id: 'appearance', label: 'Appearance' },
  approvals: { icon: ShieldCheck, id: 'approvals', label: 'Approvals' },
  computer: { icon: Monitor, id: 'computer', label: 'Devices' },
  connect: { icon: Globe, id: 'connect', label: 'Hex Connect' },
  diagnostics: { icon: Activity, id: 'diagnostics', label: 'Diagnostics' },
  experimental: { icon: FlaskConical, id: 'experimental', label: 'Experimental' },
  memory: { icon: Brain, id: 'memory', label: 'Memory' },
  network: { icon: Smartphone, id: 'network', label: 'Pair a device' },
  notifications: { icon: Bell, id: 'notifications', label: 'Notifications' },
  plugins: { icon: Puzzle, id: 'plugins', label: 'Plugins' },
  privacy: { icon: ShieldEllipsis, id: 'privacy', label: 'Privacy' },
  providers: { icon: KeyRound, id: 'providers', label: 'Providers' },
  updates: { icon: Download, id: 'updates', label: 'Updates' },
  usage: { icon: Gauge, id: 'usage', label: 'Usage' },
  vault: { icon: LockKeyhole, id: 'vault', label: 'Vault' },
  voice: { icon: Mic, id: 'voice', label: 'Voice' }
}

const GROUPS: { ids: SettingsTab[]; label: string }[] = [
  { ids: ['providers', 'usage'], label: 'Models' },
  { ids: ['plugins', 'vault'], label: 'Bots' },
  { ids: ['computer', 'connect'], label: 'Connections' },
  { ids: ['memory', 'voice', 'approvals', 'notifications', 'appearance'], label: 'You' },
  { ids: ['updates', 'privacy', 'about'], label: 'App' },
  { ids: ['diagnostics', 'experimental'], label: 'Advanced' }
]

function SettingsDialog() {
  const { tab } = Route.useParams()
  const navigate = useNavigate()
  const usageSupported = useMe(state => state.usageSupported)
  // Voice is in the list once it is installed from Plugins.
  const voiceInstalled = useVoiceInstalled()

  const visible = (item: SettingsTab) =>
    item === 'usage'
      ? Boolean(usageSupported)
      : item !== 'voice' || voiceInstalled || tab === 'voice'

  const tabs: SettingsTabGroup<SettingsTab>[] = GROUPS.map(group => ({
    items: group.ids.filter(visible).map(id => ITEMS[id]),
    label: group.label
  }))

  return (
    <>
      <AppShell />
      <SettingsShell
        closeLabel="Close settings"
        current={tab === 'network' ? 'computer' : (tab as SettingsTab)}
        label="Settings"
        navLabel="Settings tabs"
        onClose={() => void navigate({ to: '/' })}
        onSelect={item => void navigate({ to: '/settings/$tab', params: { tab: item } })}
        tabs={tabs}
      >
        <Suspense fallback={<p className="p-10 text-muted">Loading…</p>}>
          <SettingsPanel tab={tab} />
        </Suspense>
      </SettingsShell>
    </>
  )
}
