import { Ionicons } from '@expo/vector-icons'
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'

import {
  Banner,
  Button,
  Group,
  IconChip,
  type IconName,
  radius,
  Row,
  Screen,
  SoftEdges,
  Text,
  TopFade,
  useTheme
} from '../ui'
import type { ConnectionState, DaemonOverview } from './types'

/** One of the daemon's areas, opened on a front card. */
export interface DaemonArea {
  key:
    | 'about'
    | 'activity'
    | 'approvals'
    | 'computer'
    | 'connect'
    | 'connectors'
    | 'daemon-memory'
    | 'devices'
    | 'experimental'
    | 'licenses'
    | 'network'
    | 'notifications'
    | 'vault'
    | 'plugins'
    | 'privacy'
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
  groups: { title?: string; areas: DaemonArea[] }[]
  onOpenArea: (key: DaemonArea['key']) => void
  onReconnect?: () => void
  onPairAgain?: () => void
  onDisconnect?: () => void
  refreshing?: boolean
  onRefresh?: () => void
}

const STATE: Record<ConnectionState, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  offline: 'Offline',
  reconnecting: 'Reconnecting',
  unauthorized: 'Signed out'
}

/** The daemon this phone talks to and its settings, in the desktop's order. */
export function SettingsScreen({
  daemon,
  error,
  groups,
  onDisconnect,
  onDismissError,
  onOpenArea,
  onPairAgain,
  onReconnect,
  onRefresh,
  onSwitchDaemon,
  refreshing,
  user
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
            {/* The whole card switches daemons; a button inside a button
                breaks on the web, so this is only its mark. */}
            <View style={[styles.switchMark, { backgroundColor: theme.fill }]} testID="daemon-switch">
              <Ionicons color={theme.text} name="chevron-expand" size={20} />
            </View>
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

          {groups.map(group => (
            <Group key={group.title ?? group.areas[0]?.key} separatorInset={56} title={group.title}>
              {group.areas.map(area => (
                <Row
                  chevron
                  key={area.key}
                  leading={<IconChip name={area.icon} />}
                  meta={area.detail}
                  onPress={() => onOpenArea(area.key)}
                  testID={`daemon-${area.key}`}
                  title={area.label}
                />
              ))}
            </Group>
          ))}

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
  switchMark: { alignItems: 'center', borderRadius: 22, height: 44, justifyContent: 'center', width: 44 },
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
})
