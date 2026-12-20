import { Ionicons } from '@expo/vector-icons'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import Svg, { Path } from 'react-native-svg'

import {
  activityTime,
  filterActivity,
  watchActivity,
  type DeviceActivity,
  accessMode,
  accessModes,
  accessSummary,
  fullWarning,
  modeNote,
  connectionLabel,
  routeDetail,
  DEVICE_VIEW_KEY,
  deviceCaption,
  deviceDirectory,
  type DeviceEntry,
  deviceIcon,
  deviceStatus,
  type DeviceView,
  directorySections,
  signInCaption,
  scopeWarning,
  sharedServices
} from '../../../web/src/lib/device-directory'
import type { AccessMode, DeviceService } from '../../../web/src/lib/types'
import type { useMobile } from '../core/useMobile'
import { botPhoto } from '../core/avatar'
import {
  Banner,
  Button,
  BotFace,
  confirm,
  Field,
  Group,
  Row,
  Segmented,
  SwitchRow,
  Text,
  useTheme
} from '../ui'

type Mobile = ReturnType<typeof useMobile>

const glyphs = {
  host: 'server-outline',
  vm: 'desktop-outline',
  phone: 'phone-portrait-outline',
  tablet: 'tablet-portrait-outline',
  browser: 'globe-outline',
  computer: 'laptop-outline'
} as const

export function Devices({
  entries,
  open,
  pair
}: {
  entries: DeviceEntry[]
  open: (device: DeviceEntry) => void
  pair: () => void
}) {
  const theme = useTheme()
  const [query, setQuery] = useState('')
  const [view, setView] = useState<DeviceView>('map')
  useEffect(() => {
    let active = true
    void AsyncStorage.getItem(DEVICE_VIEW_KEY)
      .then(value => {
        if (active && value === 'list') setView(value)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])
  const { main: found, other } = directorySections(entries, query)
  const [expanded, setExpanded] = useState(false)
  const host = found.find(e => e.id === 'host')
  const map = view === 'map' && Boolean(host)
  const node = (entry: DeviceEntry) => {
    const routes = entry.client?.connections?.map(connectionLabel)
    const services = sharedServices(entry)
    const status =
      entry.id === 'host' || entry.id === 'vm'
        ? deviceCaption(entry)
        : [
            entry.client?.hostname !== entry.name && entry.client?.hostname,
            entry.os,
            entry.current ? 'This device' : '',
            routes?.join(', ') || deviceStatus(entry)
          ]
            .filter(Boolean)
            .join(' · ')
    return (
      <Row
        key={entry.id}
        title={entry.name}
        leading={
          <View>
            <Ionicons name={glyphs[deviceIcon(entry)]} size={22} color={theme.text} />
            <View
              style={[
                styles.dot,
                {
                  backgroundColor: entry.online ? theme.success : theme.faint,
                  borderColor: theme.surface
                }
              ]}
            />
          </View>
        }
        subtitle={status + (!map && services.length ? '\n' + services.join(', ') : '')}
        subtitleLines={3}
        chevron
        onPress={() => open(entry)}
        testID={'device-' + entry.id}
      />
    )
  }
  const branches = found.filter(e => e.id !== 'host')
  return (
    <>
      <Segmented<DeviceView>
        options={[
          { key: 'map', label: 'Map' },
          { key: 'list', label: 'List' }
        ]}
        selected={view}
        onChange={mode => {
          setView(mode)
          void AsyncStorage.setItem(DEVICE_VIEW_KEY, mode).catch(() => {})
        }}
        testID="devices-view"
      />
      <Field
        label="Find a device"
        placeholder="Find a device"
        value={query}
        onChangeText={setQuery}
        testID="devices-search"
        autoCapitalize="none"
        hideLabel
      />
      {map && host ? (
        <View>
          <Group>{node(host)}</Group>
          {branches.map((entry, index) => (
            <View key={entry.id} style={styles.branch}>
              <View style={styles.line}>
                <Svg width="100%" height="100%" viewBox="0 0 40 80" preserveAspectRatio="none">
                  <Path
                    d={
                      index === branches.length - 1
                        ? 'M20 0 V24 Q20 45 40 45'
                        : 'M20 0 V80 M20 24 Q20 45 40 45'
                    }
                    fill="none"
                    stroke={theme.hairline}
                    strokeWidth={2}
                  />
                  <Path
                    d="M20 0 V24 Q20 45 40 45"
                    fill="none"
                    stroke={entry.online ? theme.success : theme.muted}
                    strokeDasharray={entry.online ? undefined : '3 4'}
                    strokeWidth={1.4}
                  />
                </Svg>
              </View>
              <View style={styles.child}>
                <Group>{node(entry)}</Group>
              </View>
            </View>
          ))}
        </View>
      ) : found.length ? (
        <Group>{found.map(node)}</Group>
      ) : (
        <Text tone="muted">No matching devices</Text>
      )}
      {other.length ? (
        <Group>
          <Row
            testID="devices-other"
            title={`Other sign-ins (${other.length})`}
            trailing={
              <Ionicons
                name={expanded ? 'chevron-up' : 'chevron-down'}
                size={16}
                color={theme.muted}
              />
            }
            onPress={() => setExpanded(!expanded)}
          />
          {expanded &&
            other.map(entry => (
              <Row
                key={entry.id}
                testID={'device-' + entry.id}
                title={entry.name}
                subtitle={signInCaption(entry)}
                chevron
                onPress={() => open(entry)}
              />
            ))}
        </Group>
      ) : null}
      <Group>
        <Row
          testID="devices-pair"
          title="Pair a device"
          subtitle="Local connections and pairing codes"
          onPress={pair}
          chevron
          leading={<Ionicons name="add" color={theme.text} size={21} />}
        />
      </Group>
    </>
  )
}

export function BotAccess({ mobile, entry }: { mobile: Mobile; entry: DeviceEntry }) {
  const theme = useTheme()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const bots = mobile.bots.filter(b =>
    (b.display_name + ' ' + b.name + ' ' + accessSummary(entry, b.name))
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  )
  const change = (name: string, display: string, mode: AccessMode) => {
    if (busy || mobile.connection !== 'connected' || mode === accessMode(entry.access, name)) return
    const apply = () => {
      setBusy(true)
      setError('')
      void mobile
        .computersCall('hexbot.computers.access', { computer: entry.id, bot: name, mode })
        .catch(e => setError(String(e)))
        .finally(() => setBusy(false))
    }
    if (mode === 'full')
      confirm('Give ' + display + ' Full Access?', fullWarning(entry.name, display), apply)
    else apply()
  }
  return (
    <>
      <Field
        label="Find a bot"
        placeholder="Find a bot or service"
        hideLabel
        value={query}
        onChangeText={setQuery}
        testID="access-search"
      />
      {error ? <Banner message={error} tone="danger" testID="access-error" /> : null}
      <Group footer="Choose Custom to use the permissions set in Sharing. Switching back to Custom restores those choices.">
        {bots.map(b => (
          <View key={b.name}>
            <Row
              title={b.display_name}
              subtitle={accessSummary(entry, b.name)}
              testID={'access-' + b.name}
              onPress={() => setSelected(selected === b.name ? '' : b.name)}
              leading={
                <BotFace name={b.display_name} face={b.face} imageUri={botPhoto(b)} size={28} />
              }
              trailing={
                <Ionicons
                  name={selected === b.name ? 'chevron-down' : 'chevron-forward'}
                  size={16}
                  color={theme.text}
                />
              }
            />
            {selected === b.name && (
              <View style={{ paddingHorizontal: 12, paddingBottom: 12 }}>
                <Segmented<AccessMode>
                  options={[...accessModes]}
                  selected={accessMode(entry.access, b.name)}
                  onChange={mode => change(b.name, b.display_name, mode)}
                  testID={'access-mode-' + b.name}
                />
              </View>
            )}
          </View>
        ))}
        {!bots.length && <Row title="No bots found" testID="access-empty" />}
      </Group>
      {entry.access?.transfers?.length ? (
        <Group
          title="Sharing between bots"
          footer="Only the sending bot can start a read. It still needs access to the service."
        >
          {entry.access.transfers.map(grant => (
            <Row
              key={grant.id}
              testID={'transfer-' + grant.id}
              title={grant.name}
              subtitle={grant.from + ' → ' + grant.to}
              trailing={
                <Button
                  size="small"
                  variant="secondary"
                  label="Revoke"
                  disabled={busy}
                  testID={'revoke-transfer-' + grant.id}
                  onPress={() => {
                    setBusy(true)
                    setError('')
                    void mobile
                      .computersCall('hexbot.computers.revoke_transfer', {
                        computer: entry.id,
                        id: grant.id
                      })
                      .catch(e => setError(String(e)))
                      .finally(() => setBusy(false))
                  }}
                />
              }
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}

export function ServiceAccess({
  mobile,
  source,
  device,
  compact = false,
  bot
}: {
  mobile: Mobile
  source: DeviceService
  compact?: boolean
  device: string
  bot?: string
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const grouped = !bot && (compact || mobile.bots.length > 6)
  const theme = useTheme()
  const assigned = source.assigned ?? source.bots
  const toggle = (name: string, on: boolean) => {
    const current = mobile.sameSession()
    const enablePlugin = on && source.computer_use?.includes(name) === false
    const apply = () => {
      if (!current()) return
      setBusy(true)
      setError('')
      void mobile
        .computersCall(
          source.service === 'computer_use'
            ? 'hexbot.computers.grant'
            : 'hexbot.computers.grant_service',
          {
            computer: source.computer,
            ...(source.service === 'computer_use'
              ? { capability: 'screen', enable_computer_use: enablePlugin }
              : { service: source.service }),
            bot: name,
            on
          }
        )
        .catch(e => setError(String(e)))
        .finally(() => setBusy(false))
    }
    if (enablePlugin)
      confirm(
        'Turn on Computer Use?',
        'This gives the bot access to ' +
          device +
          ' and any other shared screens already assigned to it. Terminal access stays unchanged.',
        apply
      )
    else if (!on && source.all_devices.includes(name))
      confirm('Limit ' + source.name + ' to selected devices?', scopeWarning, apply)
    else apply()
  }
  return (
    <Group
      title={compact ? undefined : device + ' · ' + source.name}
      footer={source.available ? undefined : 'Sharing is paused. You can still remove access.'}
    >
      {error ? <Banner message={error} tone="danger" testID="device-service-error" /> : null}
      {grouped ? (
        <Row
          title={compact ? source.name : 'Bot access'}
          subtitle={assigned.length === 1 ? '1 bot' : assigned.length + ' bots'}
          leading={
            <Ionicons
              name={
                source.service === 'location'
                  ? 'location-outline'
                  : source.service.includes('calendar')
                    ? 'calendar-outline'
                    : source.service.includes('health')
                      ? 'heart-outline'
                      : source.service.includes('notes')
                        ? 'document-text-outline'
                        : 'apps-outline'
              }
              color={theme.text}
              size={22}
            />
          }
          testID={'source-bots-' + source.computer + '-' + source.service}
          trailing={
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              {!expanded &&
                mobile.bots
                  .filter(b => assigned.includes(b.name))
                  .slice(0, 3)
                  .map(b => (
                    <BotFace
                      key={b.name}
                      name={b.display_name}
                      face={b.face}
                      imageUri={botPhoto(b)}
                      size={21}
                    />
                  ))}
              <Ionicons
                name={expanded ? 'chevron-down' : 'chevron-forward'}
                color={theme.text}
                size={16}
              />
            </View>
          }
          onPress={() => setExpanded(!expanded)}
        />
      ) : null}
      {(!grouped || expanded) && !bot && source.preferred !== undefined ? (
        <SwitchRow
          title="Prefer this device"
          subtitle="Use first when available and allowed. You can still name another device in chat."
          value={source.preferred}
          disabled={
            busy || mobile.connection !== 'connected' || (!source.available && !source.preferred)
          }
          testID={'prefer-' + source.computer + '-' + source.service}
          onValueChange={on => {
            setBusy(true)
            setError('')
            void mobile
              .computersCall('hexbot.computers.prefer', {
                computer: source.computer,
                service: source.service,
                on
              })
              .catch(e => setError(String(e)))
              .finally(() => setBusy(false))
          }}
        />
      ) : null}
      {mobile.bots.length > 6 && (!grouped || expanded) && !bot ? (
        <Field
          label="Find a bot"
          placeholder="Find a bot"
          testID="source-bot-search"
          hideLabel
          value={query}
          onChangeText={setQuery}
        />
      ) : null}
      {(!grouped || expanded) &&
        mobile.bots
          .filter(
            b =>
              (!bot || bot === b.name) &&
              (b.name + ' ' + b.display_name).toLowerCase().includes(query.trim().toLowerCase())
          )
          .map(b => {
            const on = assigned.includes(b.name)
            const note = modeNote(accessMode(source.access, b.name))
            return (
              <SwitchRow
                key={b.name}
                title={b.display_name}
                value={on}
                leading={
                  <BotFace name={b.display_name} face={b.face} imageUri={botPhoto(b)} size={23} />
                }
                disabled={
                  Boolean(note) ||
                  busy ||
                  mobile.connection !== 'connected' ||
                  (!on && !source.available)
                }
                subtitle={
                  note ??
                  (on && source.computer_use?.includes(b.name) === false
                    ? 'Computer Use is off'
                    : source.all_devices.includes(b.name)
                      ? 'All sharing devices'
                      : undefined)
                }
                testID={`source-${source.computer}-${source.service}-${b.name}`}
                onValueChange={next => toggle(b.name, next)}
              />
            )
          })}
    </Group>
  )
}

export function PluginSources({
  mobile,
  service,
  bot
}: {
  mobile: Mobile
  service: string
  bot?: string
}) {
  useEffect(() => {
    void mobile.loadComputers().catch(() => {})
  }, [mobile.connects])
  if (typeof mobile.computersListed === 'object')
    return (
      <Banner message={mobile.computersListed.error} tone="danger" testID="device-sources-error" />
    )
  if (mobile.computersListed !== 'listed' || !mobile.devices || !mobile.computers) return null
  const entries = deviceDirectory(mobile.computers, mobile.devices, mobile.deviceServices)
  const targets = entries.filter(e => e.services.some(s => s.service === service))
  return targets.length ? (
    <>
      {targets.map(entry => (
        <ServiceAccess
          key={entry.id}
          mobile={mobile}
          device={entry.name}
          source={entry.services.find(s => s.service === service)!}
          bot={bot}
        />
      ))}
    </>
  ) : (
    <Text variant="footnote" tone="muted">
      Open Devices on the source device to share this service.
    </Text>
  )
}

export function Activity({ entry, mobile }: { entry: DeviceEntry; mobile: Mobile }) {
  const [rows, setRows] = useState<DeviceActivity[] | null>(null)
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  useEffect(
    () =>
      watchActivity(
        entry.id,
        mobile.rpc,
        next => {
          setRows(next)
          setError('')
        },
        setError
      ),
    [entry.id, mobile.connects, mobile.rpc]
  )
  const found = filterActivity(rows ?? [], query)
  return (
    <>
      <Field
        label="Search activity"
        placeholder="Search activity"
        hideLabel
        value={query}
        onChangeText={setQuery}
        testID="activity-search"
      />
      {error ? <Banner message={error} tone="danger" testID="activity-error" /> : null}
      {rows ? (
        <Group footer="Recent requests since Hexbot started. Contents stay out of this list.">
          {!found.length ? (
            <Row title={query ? 'No matches' : 'No recent activity'} testID="activity-empty" />
          ) : null}
          {found.map(row => (
            <Row
              key={row.id}
              title={row.action + ' · ' + row.bot}
              subtitle={activityTime(row) + ' · ' + row.status}
              testID={'activity-' + row.id}
              trailing={
                row.can_stop ? (
                  <Button
                    label="Stop"
                    size="small"
                    variant="secondary"
                    testID={'stop-' + row.id}
                    onPress={() =>
                      void mobile
                        .rpc('hexbot.computers.stop_request', {
                          computer: entry.id,
                          request: row.id
                        })
                        .catch(e => setError(String(e)))
                    }
                  />
                ) : null
              }
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}

export function DeviceConnection({
  entry,
  directLan,
  revoke
}: {
  entry: DeviceEntry
  directLan: (on: boolean) => void
  revoke: (id: string) => void
}) {
  const client = entry.client
  const last = client?.last_seen_at
  return (
    <Group title="Connection">
      <Row title={entry.os || 'Device'} subtitle={deviceStatus(entry)} testID="device-connection" />
      {client?.connections?.map((route, i) => (
        <Row
          key={i}
          title={connectionLabel(route)}
          subtitle={routeDetail(route)}
          testID={'device-route-' + i}
        />
      ))}
      {client && entry.id !== 'host' && client.direct_lan !== undefined ? (
        <SwitchRow
          title="Allow direct LAN from Hex Connect"
          subtitle="Use the fastest verified route on the next connection. Only enable this on trusted networks. Local traffic may be unencrypted."
          testID="device-direct-lan"
          value={client.direct_lan}
          onValueChange={directLan}
        />
      ) : null}
      {last ? (
        <Row
          title="Last seen"
          subtitle={new Date(last * (last < 10000000000 ? 1000 : 1)).toLocaleString()}
          testID="device-last-seen"
        />
      ) : null}
      {client && entry.id !== 'host' && !entry.current ? (
        <Row
          title="Revoke device"
          testID="device-revoke"
          onPress={() =>
            confirm(
              'Revoke ' + entry.name + '?',
              'This device will disconnect and bots will lose access to what it shares. Pair it again to reconnect.',
              () => revoke(client.id)
            )
          }
        />
      ) : null}
    </Group>
  )
}

const styles = StyleSheet.create({
  branch: { flexDirection: 'row' },
  line: { width: 40 },
  child: { flex: 1, paddingTop: 12 },
  dot: {
    position: 'absolute',
    right: -2,
    bottom: -1,
    borderRadius: 6,
    borderWidth: 1.5,
    width: 10,
    height: 10
  }
})
