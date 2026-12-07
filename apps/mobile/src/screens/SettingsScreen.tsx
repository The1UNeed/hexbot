import { Ionicons } from '@expo/vector-icons'
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'

import {
  Banner,
  BotFace,
  Button,
  Group,
  IconButton,
  type IconName,
  radius,
  Row,
  Screen,
  SoftEdges,
  STATUS_LABELS,
  SwitchRow,
  Text,
  TopFade,
  useTheme,
  withAlpha
} from '../ui'
import type { BotSummary, ConnectionState, DaemonOverview } from './types'

/** One of the daemon's areas, opened on a front card. */
export interface DaemonArea {
  key:
    | 'about'
    | 'activity'
    | 'computer'
    | 'connect'
    | 'connectors'
    | 'devices'
    | 'experimental'
    | 'licenses'
    | 'network'
    | 'notifications'
    | 'vault'
    | 'plugins'
    | 'providers'
    | 'settings'
    | 'skills'
    | 'updates'
    | 'usage'
    | 'voice'
  label: string
  detail?: string | null
  icon: IconName
}

export interface SettingsScreenProps {
  daemon: DaemonOverview | null
  error?: string | null
  onDismissError?: () => void
  /** Signed-in person on this daemon. */
  user?: { name: string } | null
  /** Opens the list of saved daemons to switch between. */
  onSwitchDaemon: () => void
  /** Bots that are working, stopped or waiting; each opens where it is. */
  busy: BotSummary[]
  onOpenPulse: (id: string) => void
  groups: { title?: string; areas: DaemonArea[] }[]
  onOpenArea: (key: DaemonArea['key']) => void
  onReconnect?: () => void
  onPairAgain?: () => void
  onDisconnect?: () => void
  refreshing?: boolean
  onRefresh?: () => void
  /** Anonymous usage data from this phone; leave out where it cannot be sent. */
  usageData?: { on: boolean; onChange: (on: boolean) => void; onOpenDocs: () => void }
  /** What this phone shares with bots; leave out where it can't share (the browser preview, the demo). */
  phone?: {
    calendar: boolean
    location: boolean
    onChange: (what: 'calendar' | 'location', on: boolean) => void
  }
}

const STATE: Record<ConnectionState, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  offline: 'Offline',
  reconnecting: 'Reconnecting',
  unauthorized: 'Signed out'
}

/** The daemon this phone talks to, what its bots are doing, and its settings. */
export function SettingsScreen({
  busy,
  daemon,
  error,
  groups,
  onDisconnect,
  onDismissError,
  onOpenArea,
  onOpenPulse,
  onPairAgain,
  onReconnect,
  onRefresh,
  onSwitchDaemon,
  refreshing,
  usageData,
  user,
  phone
}: SettingsScreenProps) {
  const theme = useTheme()
  const via =
    daemon?.via === 'connect'
      ? 'through Hex Connect'
      : daemon?.via === 'demo'
        ? 'Sample bots on this phone'
        : 'on the local network'

  return (
    <Screen background="grouped" edges={['left', 'right']} testID="settings-screen">
      <SoftEdges>
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: 24 }]}
          contentInsetAdjustmentBehavior="automatic"
          refreshControl={
            onRefresh ? (
              <RefreshControl onRefresh={onRefresh} refreshing={!!refreshing} />
            ) : undefined
          }
          testID="settings-list"
        >
          <Pressable
            accessibilityHint="Switch to another daemon"
            accessibilityRole="button"
            onPress={onSwitchDaemon}
            style={({ pressed }) => [
              styles.daemon,
              { backgroundColor: pressed ? theme.pressed : theme.surface }
            ]}
            testID="daemon-current"
          >
            <View style={[styles.glyph, { backgroundColor: theme.fill }]}>
              <Ionicons
                color={theme.text}
                name={
                  daemon?.via === 'connect'
                    ? 'cloud-outline'
                    : daemon?.via === 'demo'
                      ? 'flask-outline'
                      : 'desktop-outline'
                }
                size={26}
              />
              {daemon ? (
                <View
                  style={[
                    styles.glyphDot,
                    {
                      backgroundColor:
                        daemon.state === 'connected'
                          ? theme.success
                          : daemon.state === 'offline' || daemon.state === 'unauthorized'
                            ? theme.danger
                            : theme.warning,
                      borderColor: theme.surface
                    }
                  ]}
                />
              ) : null}
            </View>
            <View style={styles.daemonText}>
              <Text accessibilityRole="header" numberOfLines={1} variant="title">
                {daemon?.name ?? 'Not connected'}
              </Text>
              <Text numberOfLines={2} tone="muted" variant="footnote">
                {daemon
                  ? daemon.via === 'demo'
                    ? via
                    : `${STATE[daemon.state]} ${via}`
                  : 'Add a daemon to run your bots.'}
              </Text>
              {daemon?.version || daemon?.platform ? (
                <Text numberOfLines={1} tone="faint" variant="caption">
                  {[daemon.version ? `Version ${daemon.version}` : null, daemon.platform]
                    .filter(Boolean)
                    .join(', ')}
                </Text>
              ) : null}
            </View>
            <IconButton
              accessibilityLabel="Switch daemon"
              icon="chevron-expand"
              iconSize={20}
              onPress={onSwitchDaemon}
              testID="daemon-switch"
              variant="tinted"
            />
          </Pressable>

          {error ? (
            <Banner
              actionLabel="Dismiss"
              message={error}
              onAction={onDismissError}
              testID="app-error"
            />
          ) : null}

          {daemon && (daemon.state === 'offline' || daemon.state === 'unauthorized') ? (
            <Banner
              actionLabel={daemon.state === 'unauthorized' ? 'Pair again' : 'Try again'}
              message={
                daemon.state === 'unauthorized'
                  ? `${daemon.name} no longer accepts this phone.`
                  : `Cannot reach ${daemon.name}. It may be asleep or off the network.`
              }
              onAction={daemon.state === 'unauthorized' ? onPairAgain : onReconnect}
              testID="daemon-reconnect"
            />
          ) : null}

          {daemon && daemon.via !== 'demo' ? (
            <Group testID="daemon-pulse" title="Right now">
              {busy.length ? (
                busy.slice(0, 5).map(bot => {
                  const color =
                    bot.status === 'needs_you'
                      ? theme.accent
                      : bot.status === 'stopped'
                        ? theme.danger
                        : theme.info
                  return (
                    <Row
                      key={bot.id}
                      leading={<BotFace {...bot} size={30} />}
                      onPress={() => onOpenPulse(bot.id)}
                      testID={`pulse-${bot.id}`}
                      title={`${bot.name}: ${bot.activity || STATUS_LABELS[bot.status!]}`}
                      trailing={
                        <View style={[styles.tag, { backgroundColor: withAlpha(color, 0.14) }]}>
                          <Text style={{ color }} variant="caption">
                            {bot.status === 'needs_you' ? 'Review' : 'Open'}
                          </Text>
                        </View>
                      }
                    />
                  )
                })
              ) : (
                <Row
                  leading={<Ionicons color={theme.success} name="checkmark-circle" size={22} />}
                  testID="pulse-idle"
                  title="Every bot is idle."
                />
              )}
            </Group>
          ) : null}

          {groups.map(group => (
            <Group key={group.title ?? group.areas[0]?.key} separatorInset={56} title={group.title}>
              {group.areas.map(area => (
                <Row
                  chevron
                  key={area.key}
                  leading={<Ionicons color={theme.text} name={area.icon} size={22} />}
                  meta={area.detail}
                  onPress={() => onOpenArea(area.key)}
                  testID={`daemon-${area.key}`}
                  title={area.label}
                />
              ))}
            </Group>
          ))}

          {phone ? (
            <Group
              footer="Bots you give Phone calendar or Location in Settings, Plugins reach them while Hexbot is open here. Where the phone is is read only when a bot asks, and never kept."
              title="This phone"
            >
              <SwitchRow
                onValueChange={on => phone.onChange('calendar', on)}
                testID="settings-phone-calendar"
                title="Share its calendar with bots"
                value={phone.calendar}
              />
              <SwitchRow
                onValueChange={on => phone.onChange('location', on)}
                testID="settings-phone-location"
                title="Share where it is with bots"
                value={phone.location}
              />
            </Group>
          ) : null}

          {usageData ? (
            <Group
              footer="Once a day: that the app was opened, its version, and whether this is a phone or a tablet. Never what you write, names, or your location."
              title="Privacy"
            >
              <SwitchRow
                onValueChange={usageData.onChange}
                testID="settings-usage-data"
                title="Share anonymous usage data"
                value={usageData.on}
              />
              <Row
                chevron
                onPress={usageData.onOpenDocs}
                testID="settings-usage-docs"
                title="Every event we collect"
              />
            </Group>
          ) : null}

          {user || onDisconnect ? (
            <View style={styles.footer}>
              <Text numberOfLines={1} style={styles.fill} tone="muted" variant="footnote">
                {user ? `Signed in as ${user.name}` : ''}
              </Text>
              {onDisconnect ? (
                <Button
                  label={daemon?.via === 'demo' ? 'Leave the demo' : 'Disconnect'}
                  onPress={onDisconnect}
                  style={styles.footerButton}
                  testID="daemon-disconnect"
                  variant="plain"
                />
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </SoftEdges>
      <TopFade color={theme.grouped} />
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { gap: 24, paddingHorizontal: 16, paddingTop: 8 },
  daemon: {
    alignItems: 'center',
    borderRadius: radius.panel,
    flexDirection: 'row',
    gap: 14,
    padding: 16
  },
  daemonText: { flex: 1, gap: 1 },
  fill: { flex: 1 },
  footer: { alignItems: 'center', flexDirection: 'row', gap: 8, paddingHorizontal: 4 },
  footerButton: { marginRight: -8 },
  glyph: {
    alignItems: 'center',
    borderRadius: 18,
    height: 56,
    justifyContent: 'center',
    width: 56
  },
  glyphDot: {
    borderRadius: 7,
    borderWidth: 2,
    bottom: -2,
    height: 14,
    position: 'absolute',
    right: -2,
    width: 14
  },
  tag: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 }
})
