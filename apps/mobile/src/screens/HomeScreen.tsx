import { type ComponentRef, memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  TextInput,
  View
} from 'react-native'
import { Ionicons } from '@expo/vector-icons'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import {
  Banner,
  BotFace,
  Button,
  ContextMenu,
  CountBadge,
  EmptyState,
  Field,
  FLOAT_GAP,
  FloatingBar,
  formatListTime,
  Glass,
  HIT,
  IconButton,
  type MenuFrame,
  type MenuItem,
  ModalSheet,
  PersonFace,
  radius,
  RoomFace,
  Screen,
  ScrollSurface,
  SoftEdges,
  Text,
  type Theme,
  useDockInsets,
  useFloatHeight,
  useTheme
} from '../ui'
import { matchesQuery } from '../../../web/src/lib/search'
import type { FoundEverywhere, FoundPlace } from '../../../web/src/lib/types'
import { foundCount, FoundEverywhereList, useEverywhere } from './FoundEverywhere'
import type { BotSummary, ConnectionState, ConversationSummary, DaemonOverview } from './types'

export interface HomeScreenProps {
  error?: string | null
  onDismissError?: () => void

  /** Bot chats, rooms and Check-ins, in any order; the list sorts them. */
  conversations: ConversationSummary[]
  onOpen: (conversation: ConversationSummary) => void
  /**
   * Long press opens the row's menu: Pin, Mark as read, Rename and Settings.
   * Each is offered when its handler is set. Settings opens the bot's profile
   * or the room's settings.
   */
  onSettings?: (conversation: ConversationSummary) => void
  onPin?: (conversation: ConversationSummary, pinned: boolean) => void
  onMarkRead?: (conversation: ConversationSummary) => void
  onRename?: (conversation: ConversationSummary, name: string) => Promise<unknown>
  /** Copies a bot; not the primary bot, there is only one. */
  onDuplicate?: (conversation: ConversationSummary) => void
  /** Searches every chat and room; an older daemon can't, and only names are searched. */
  onSearch?: (query: string) => Promise<FoundEverywhere>
  /** Opens a found message where it was said. */
  onOpenFound?: (place: FoundPlace) => void
  /** Bots waiting on you in a conversation between bots, which has no row of its own. */
  waiting?: BotSummary[]
  onOpenPulse?: (id: string) => void

  onNewBot?: () => void
  onNewRoom?: () => void
  /**
   * Set while a daemon upgraded from before the primary bot has none. Add
   * creates HexBot; without it, the user promotes a bot from its profile.
   */
  primaryChoice?: { onAdd?: () => void } | null
  /** Set while this phone does not show Hexbot's notifications. */
  notificationsPrompt?: { onEnable: () => void; onClose: () => void } | null

  daemon: DaemonOverview | null
  /** Signed-in person on this daemon; their initials open Settings. */
  user?: { id?: string; name: string } | null
  onOpenSettings?: () => void
  /** Every bot and scheduled job, behind the grid button. */
  onOpenLibrary?: () => void
  /** Set when there is another daemon to switch to; the header names this one. */
  onSwitchDaemon?: () => void
  onReconnect?: () => void

  refreshing?: boolean
  /** Settles when the refresh does, for a native pull to refresh that waits. */
  onRefresh?: () => Promise<void> | void
  /** First load: the list is empty because nothing has arrived yet. */
  loading?: boolean

  /**
   * The system draws the header, as on iOS: your initials and + are its
   * toolbar items, so iOS can move them into iPhone Duo's side rail. The
   * grid button and Search stay the screen's own dock.
   */
  systemHeader?: boolean
  /** The open conversation's row (`${kind}-${id}`), marked where the list sits beside it. */
  selected?: string | null
}

const STATE: Record<ConnectionState, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  offline: 'Offline',
  reconnecting: 'Reconnecting',
  unauthorized: 'Signed out'
}

/**
 * The conversations a search keeps: pinned ones first, in the order they were
 * pinned, and then newest first. `names` leaves out what was said last, where
 * the daemon finds what was said.
 */
export const listConversations = (
  conversations: ConversationSummary[],
  query: string,
  names = false
) =>
  conversations
    .filter(c => matches(query, names ? { ...c, preview: null } : c))
    .sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) ||
        (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    )

/**
 * A row's second line: what is happening now, in its colour, or else the
 * last thing said.
 */
export const conversationLine = (
  c: ConversationSummary,
  theme: Pick<Theme, 'danger' | 'info' | 'waiting'>
) => {
  const live =
    c.status === 'working'
      ? { color: theme.info, text: c.activity || 'Working…' }
      : c.status === 'needs_you'
        ? { color: theme.waiting, text: 'Waiting for you' }
        : c.status === 'stopped'
          ? { color: theme.danger, text: 'Stopped' }
          : null
  const text = live?.text ?? c.preview ?? (c.kind === 'room' ? roomLine(c) : null)

  return { color: live?.color, text: text?.replace(/\s+/g, ' ') ?? null }
}

const matches = (query: string, c: ConversationSummary) =>
  [c.name, c.preview, ...(c.members ?? []).map(m => m.name)].some(field =>
    matchesQuery(field ?? '', query)
  )

/**
 * Your conversations, like a messaging app: every bot's chat, every room and
 * Check-ins in one list, newest first. Settings sit behind your initials, new
 * bots and rooms behind +, and every bot and job behind the grid button.
 */
export const HomeScreen = memo(function HomeScreen(props: HomeScreenProps) {
  const { conversations, daemon, onRefresh, refreshing } = props
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const { bottom, keyboardInset } = useDockInsets(10)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const system = !!props.systemHeader
  const [menu, setMenu] = useState<Pressed | null>(null)
  const [renaming, setRenaming] = useState<ConversationSummary | null>(null)
  // A name the daemon refused comes back to the sheet, with why.
  const [refused, setRefused] = useState<{ error: string; name: string } | null>(null)
  const names = !!props.onSearch
  const shown = useMemo(
    () => listConversations(conversations, query, names),
    [conversations, names, query]
  )
  const everywhere = useEverywhere(query, props.onSearch)
  // Pinned chats sit above the list as faces; a search lists everything as rows.
  const pinned = query ? [] : shown.filter(c => c.pinned)
  const rows = query ? shown : shown.filter(c => !c.pinned)
  const hasMenu = !!(props.onSettings || props.onPin || props.onMarkRead || props.onRename)
  const canCreate = !!(props.onNewBot || props.onNewRoom)
  const [measuredTop, onTop] = useFloatHeight()
  const [measuredDock, onDock] = useFloatHeight()
  const top = insets.top
  // Before the bars are measured, keep the list clear of them.
  const topHeight = measuredTop || top + (system ? 0 : HIT + 8)
  const dockHeight = measuredDock || 52 + bottom
  const list = useRef<FlatList<ConversationSummary>>(null)
  // The reason a row's action failed sits atop the list: bring it into view.
  const showError = !!props.error && daemon?.state === 'connected'
  useEffect(() => {
    if (showError) list.current?.scrollToOffset({ animated: true, offset: 0 })
  }, [showError, props.error])

  return (
    <Screen edges={['left', 'right']} testID="home-screen">
      <ScrollSurface style={{ marginBottom: keyboardInset }}>
        <SoftEdges>
          <FlatList
            ListEmptyComponent={
              foundCount(everywhere.found) || everywhere.error ? undefined : (
                <Empty {...props} query={query} searching={everywhere.searching} />
              )
            }
            ListHeaderComponent={
              <>
                {daemon && daemon.state !== 'connected' ? (
                  <View style={styles.banner}>
                    <Banner
                      actionLabel={
                        props.onReconnect && daemon.state === 'offline' ? 'Try again' : undefined
                      }
                      message={
                        daemon.state === 'unauthorized'
                          ? `${daemon.name} no longer accepts this device. Pair again in Settings.`
                          : daemon.state === 'offline'
                            ? conversations.length
                              ? `Cannot reach ${daemon.name}. Showing what was loaded last.`
                              : `Cannot reach ${daemon.name}. It may be asleep or off the network.`
                            : `Reconnecting to ${daemon.name}…`
                      }
                      onAction={props.onReconnect}
                      testID="home-connection"
                      tone={
                        daemon.state === 'reconnecting' || daemon.state === 'connecting'
                          ? 'info'
                          : 'danger'
                      }
                    />
                  </View>
                ) : null}
                {props.error && showError ? (
                  <View style={styles.banner}>
                    <Banner
                      actionLabel="Dismiss"
                      message={props.error}
                      onAction={props.onDismissError}
                      testID="app-error"
                    />
                  </View>
                ) : null}
                {props.primaryChoice && conversations.length ? (
                  <View style={styles.banner}>
                    <Banner
                      actionLabel={props.primaryChoice.onAdd ? 'Add HexBot' : undefined}
                      message={`It sets up and looks after your other bots, rooms, scheduled jobs and settings. ${
                        props.primaryChoice.onAdd ? 'Add HexBot, or open' : 'Open'
                      } a bot's profile and choose Make primary.`}
                      onAction={props.primaryChoice.onAdd}
                      testID="home-primary-choice"
                      title="Choose a primary bot"
                      tone="info"
                    />
                  </View>
                ) : null}
                {props.notificationsPrompt && conversations.length && !query ? (
                  <View style={styles.banner}>
                    <Banner
                      actionLabel="Enable"
                      message="Know when a bot replies or needs you."
                      onAction={props.notificationsPrompt.onEnable}
                      onDismiss={props.notificationsPrompt.onClose}
                      testID="home-notifications"
                      title="Turn on notifications"
                      tone="info"
                    />
                  </View>
                ) : null}
                <PinnedFaces
                  conversations={pinned}
                  onLongPress={hasMenu ? setMenu : undefined}
                  onPress={props.onOpen}
                />
                {query ? null : (
                  <WaitingStrip bots={props.waiting ?? []} onOpen={props.onOpenPulse} />
                )}
              </>
            }
            ListFooterComponent={
              // Bots, jobs and archived rooms are one tap from the end of the list, searching or
              // not. An empty home has none, so it only offers the first bot.
              <>
                {query && props.onOpenFound ? (
                  <FoundEverywhereList
                    conversations={conversations}
                    everywhere={everywhere}
                    listed={rows.length > 0}
                    me={props.user?.id}
                    onOpen={props.onOpenFound}
                  />
                ) : null}
                {props.onOpenLibrary && conversations.length ? (
                  <View style={styles.banner}>
                    <Button
                      label="Bots, scheduled jobs and all rooms"
                      onPress={props.onOpenLibrary}
                      testID="home-library"
                      variant="secondary"
                    />
                  </View>
                ) : null}
              </>
            }
            contentContainerStyle={[
              styles.list,
              { paddingBottom: dockHeight + FLOAT_GAP, paddingTop: topHeight + FLOAT_GAP }
            ]}
            contentInsetAdjustmentBehavior="never"
            data={rows}
            keyExtractor={c => `${c.kind}-${c.id}`}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            ref={list}
            refreshControl={
              onRefresh ? (
                <RefreshControl
                  onRefresh={onRefresh}
                  progressViewOffset={topHeight}
                  refreshing={!!refreshing}
                />
              ) : undefined
            }
            scrollIndicatorInsets={{ bottom: dockHeight, top: topHeight }}
            renderItem={({ item }) => (
              <ConversationRow
                conversation={item}
                onLongPress={hasMenu ? setMenu : undefined}
                onPress={props.onOpen}
                selected={props.selected === `${item.kind}-${item.id}`}
              />
            )}
            style={styles.fill}
            testID="home-list"
          />
        </SoftEdges>
        {system ? null : (
          <FloatingBar
            edge="top"
            onLayout={onTop}
            size={topHeight + FLOAT_GAP}
            style={[styles.float, styles.floatTop, { paddingTop: top }]}
          >
            <View style={styles.header}>
              <AccountButton daemon={daemon} onPress={props.onOpenSettings} user={props.user} />
              <View style={styles.headerCenter}>
                {props.onSwitchDaemon && daemon ? (
                  <DaemonSwitch daemon={daemon} onPress={props.onSwitchDaemon} />
                ) : null}
              </View>
              <View style={styles.headerSpacer} />
            </View>
          </FloatingBar>
        )}
        <FloatingBar
          edge="bottom"
          onLayout={onDock}
          size={dockHeight + FLOAT_GAP}
          style={[styles.float, styles.dock, { paddingBottom: bottom }]}
        >
          {canCreate ? (
            <IconButton
              accessibilityLabel="New bot or room"
              icon="add"
              iconSize={26}
              onPress={() => setCreating(true)}
              size={52}
              testID="home-new"
              variant="glass"
            />
          ) : null}
          <Glass radius={26} style={styles.search}>
            <Ionicons color={theme.muted} name="search" size={20} />
            <TextInput
              accessibilityLabel="Search"
              autoCapitalize="none"
              autoCorrect={false}
              maxFontSizeMultiplier={1.4}
              onChangeText={setQuery}
              placeholder="Search"
              placeholderTextColor={theme.muted}
              returnKeyType="search"
              selectionColor={theme.accent}
              style={[styles.searchInput, { color: theme.text }]}
              testID="home-search"
              value={query}
            />
            {query ? (
              <IconButton
                accessibilityLabel="Clear search"
                color={theme.muted}
                icon="close-circle"
                iconSize={18}
                onPress={() => setQuery('')}
                size={32}
                testID="home-search-clear"
              />
            ) : null}
          </Glass>
        </FloatingBar>
      </ScrollSurface>

      {canCreate ? (
        <NewMenu
          bottom={keyboardInset + dockHeight + FLOAT_GAP}
          onClose={() => setCreating(false)}
          onNewBot={props.onNewBot}
          onNewRoom={props.onNewRoom}
          visible={creating}
        />
      ) : null}
      <RowMenu
        onClose={() => setMenu(null)}
        onDuplicate={props.onDuplicate}
        onMarkRead={props.onMarkRead}
        onOpen={props.onOpen}
        onPin={props.onPin}
        onRename={props.onRename ? setRenaming : undefined}
        onSettings={props.onSettings}
        pressed={menu}
      />
      <RenameSheet
        conversation={renaming}
        onClose={() => {
          setRenaming(null)
          setRefused(null)
        }}
        onRefused={(c, name, error) => {
          setRefused({ error, name })
          setRenaming(c)
        }}
        refused={refused}
        onRename={props.onRename}
      />
    </Screen>
  )
})

/** A long-pressed face or row, and where it sits on screen. */
interface Pressed {
  conversation: ConversationSummary
  frame: MenuFrame
  from: 'pinned' | 'row'
}

/** Measures what was long-pressed so its menu can open beside it. */
function useLongPress(
  conversation: ConversationSummary,
  from: Pressed['from'],
  onLongPress?: (pressed: Pressed) => void
) {
  const ref = useRef<ComponentRef<typeof View>>(null)
  const longPress = onLongPress
    ? () =>
        ref.current?.measureInWindow((x, y, w, h) =>
          onLongPress({ conversation, frame: { h, w, x, y }, from })
        )
    : undefined

  return { longPress, ref }
}

/** Pinned chats: each a large face and its name, three to a row. */
function PinnedFaces({
  conversations,
  onLongPress,
  onPress
}: {
  conversations: ConversationSummary[]
  onPress: (c: ConversationSummary) => void
  onLongPress?: (pressed: Pressed) => void
}) {
  if (!conversations.length) {
    return null
  }

  return (
    <View style={styles.pinnedFaces} testID="home-pinned">
      {conversations.map(c => (
        <PinnedFace
          conversation={c}
          key={`${c.kind}-${c.id}`}
          onLongPress={onLongPress}
          onPress={onPress}
        />
      ))}
    </View>
  )
}

function PinnedFace({
  conversation: c,
  onLongPress,
  onPress
}: {
  conversation: ConversationSummary
  onPress: (c: ConversationSummary) => void
  onLongPress?: (pressed: Pressed) => void
}) {
  const theme = useTheme()
  const { longPress, ref } = useLongPress(c, 'pinned', onLongPress)

  return (
    <Pressable
      accessibilityHint={c.kind === 'room' ? 'Opens the room' : 'Opens the conversation'}
      accessibilityLabel={`${c.name}, pinned`}
      accessibilityRole="button"
      delayLongPress={350}
      onLongPress={longPress}
      onPress={() => onPress(c)}
      ref={ref}
      style={({ pressed }) => [
        styles.pinnedFace,
        { backgroundColor: pressed ? theme.pressed : 'transparent' }
      ]}
      testID={`pinned-${c.kind}-${c.id}`}
    >
      <PinnedFaceBody conversation={c} />
    </Pressable>
  )
}

function PinnedFaceBody({ conversation: c }: { conversation: ConversationSummary }) {
  return (
    <>
      <View>
        {c.kind === 'room' ? (
          <RoomFace
            discord={c.discord}
            members={c.members ?? []}
            name={c.name}
            size={64}
            status={c.status}
          />
        ) : (
          <BotFace {...(c.face ?? { name: c.name })} size={64} status={c.status} />
        )}
        {c.unreadCount ? (
          <View style={styles.pinnedCount}>
            <CountBadge count={c.unreadCount} testID={`unread-${c.id}`} />
          </View>
        ) : null}
      </View>
      <Text numberOfLines={1} style={styles.pinnedName} variant="footnote">
        {c.name}
      </Text>
    </>
  )
}

/**
 * What a long press offers, beside the lifted face or row: Pin, Mark as read,
 * Rename, Duplicate for a bot, and Settings. Check-ins only open the primary bot's profile.
 */
function RowMenu({
  onClose,
  onDuplicate,
  onMarkRead,
  onOpen,
  onPin,
  onRename,
  onSettings,
  pressed
}: {
  pressed: Pressed | null
  onClose: () => void
  onOpen: (c: ConversationSummary) => void
  onDuplicate?: (c: ConversationSummary) => void
  onMarkRead?: (c: ConversationSummary) => void
  onPin?: (c: ConversationSummary, pinned: boolean) => void
  onRename?: (c: ConversationSummary) => void
  onSettings?: (c: ConversationSummary) => void
}) {
  const c = pressed?.conversation
  const own = c?.kind !== 'checkins'
  const items: MenuItem[] = c
    ? [
        onPin && own
          ? {
              icon: 'pin-outline' as const,
              key: 'pin',
              label: c.pinned ? 'Unpin' : 'Pin',
              run: () => onPin(c, !c.pinned)
            }
          : null,
        onMarkRead && own && c.unread
          ? {
              icon: 'chatbubble-outline' as const,
              key: 'read',
              label: 'Mark as read',
              run: () => onMarkRead(c)
            }
          : null,
        onRename && own
          ? { icon: 'pencil' as const, key: 'rename', label: 'Rename', run: () => onRename(c) }
          : null,
        onDuplicate && c.kind === 'bot' && !c.primary
          ? {
              icon: 'copy-outline' as const,
              key: 'duplicate',
              label: 'Duplicate',
              run: () => onDuplicate(c)
            }
          : null,
        onSettings
          ? {
              group: true,
              icon: 'settings-outline' as const,
              key: 'settings',
              label: 'Settings',
              run: () => onSettings(c)
            }
          : null
      ].filter(item => item !== null)
    : []

  return (
    <ContextMenu
      frame={pressed?.frame ?? null}
      items={items}
      onClose={onClose}
      onPreviewPress={c ? () => onOpen(c) : undefined}
      preview={
        !c ? null : pressed?.from === 'pinned' ? (
          <View style={[styles.pinnedFace, styles.fullWidth]}>
            <PinnedFaceBody conversation={c} />
          </View>
        ) : (
          <View style={[styles.row, styles.liftedRow]}>
            <RowBody conversation={c} />
          </View>
        )
      }
      previewLabel={c ? `Open ${c.name}` : undefined}
      testID="row-menu"
    />
  )
}

/**
 * Renames a bot (its name in the app; the handle stays) or a room. The new
 * name shows as the sheet closes; a name the daemon refuses comes back here.
 */
function RenameSheet({
  conversation: c,
  onClose,
  onRefused,
  onRename,
  refused
}: {
  conversation: ConversationSummary | null
  onClose: () => void
  onRefused: (c: ConversationSummary, name: string, error: string) => void
  onRename?: (c: ConversationSummary, name: string) => Promise<unknown>
  refused: { error: string; name: string } | null
}) {
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [shownFor, setShownFor] = useState<ConversationSummary | null>(null)
  const [shownRefusal, setShownRefusal] = useState(refused)

  // Each open starts from the current name, or from the one refused.
  if (c !== shownFor || refused !== shownRefusal) {
    setShownFor(c)
    setShownRefusal(refused)
    setName(refused?.name ?? c?.name ?? '')
    setError(refused?.error ?? null)
  }

  const trimmed = name.trim()
  const save = () => {
    if (!c || !onRename || !trimmed) return
    const saved = onRename(c, trimmed)
    onClose()
    saved.catch((e: unknown) => onRefused(c, trimmed, e instanceof Error ? e.message : String(e)))
  }

  return (
    <ModalSheet
      action={{
        disabled: !trimmed || trimmed === c?.name,
        label: 'Rename',
        onPress: save
      }}
      closeLabel="Cancel"
      onClose={onClose}
      testID="rename-sheet"
      title={c?.kind === 'room' ? 'Rename room' : 'Rename bot'}
      visible={!!c}
    >
      <Field
        autoFocus
        error={error}
        label="Name"
        onChangeText={setName}
        onSubmitEditing={save}
        returnKeyType="done"
        selectTextOnFocus
        testID="rename-name"
        value={name}
      />
    </ModalSheet>
  )
}

/** What + makes, as a small menu under the button. */
function NewMenu({
  bottom,
  onClose,
  onNewBot,
  onNewRoom,
  visible
}: {
  visible: boolean
  /** How far above the screen's bottom edge it opens: just over the dock. */
  bottom: number
  onClose: () => void
  onNewBot?: () => void
  onNewRoom?: () => void
}) {
  const theme = useTheme()
  const items = [
    onNewBot ? { icon: 'happy-outline', key: 'bot', label: 'New bot', run: onNewBot } : null,
    onNewRoom ? { icon: 'people-outline', key: 'room', label: 'New room', run: onNewRoom } : null
  ].filter(item => item !== null)

  return (
    <Modal
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
      transparent
      visible={visible}
    >
      <Pressable
        accessibilityLabel="Close menu"
        onPress={onClose}
        style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.08)' }]}
        testID="home-new-backdrop"
      />
      <View
        style={[
          styles.menu,
          {
            backgroundColor: theme.surface,
            borderColor: theme.chromeBorder,
            bottom
          }
        ]}
        testID="home-new-menu"
      >
        {items.map((item, index) => (
          <Pressable
            accessibilityRole="menuitem"
            key={item.key}
            onPress={() => {
              onClose()
              item.run()
            }}
            style={({ pressed }) => [
              styles.menuItem,
              index > 0 && {
                borderTopColor: theme.hairline,
                borderTopWidth: StyleSheet.hairlineWidth
              },
              { backgroundColor: pressed ? theme.pressed : 'transparent' }
            ]}
            testID={`home-new-${item.key}`}
          >
            <Text style={styles.fill} variant="body">
              {item.label}
            </Text>
            <Ionicons color={theme.text} name={item.icon as 'happy-outline'} size={20} />
          </Pressable>
        ))}
      </View>
    </Modal>
  )
}

/** This daemon's name; a press switches to another one. */
export function DaemonSwitch({ daemon, onPress }: { daemon: DaemonOverview; onPress: () => void }) {
  const theme = useTheme()

  return (
    <Pressable
      accessibilityHint="Switch to another daemon"
      accessibilityLabel={`${daemon.name}, ${STATE[daemon.state]}`}
      accessibilityRole="button"
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => [styles.daemonName, { opacity: pressed ? 0.6 : 1 }]}
      testID="daemon-pill"
    >
      <Text numberOfLines={1} style={styles.shrink} tone="muted" variant="subhead">
        {daemon.name}
      </Text>
      <Ionicons color={theme.muted} name="chevron-expand" size={14} />
    </Pressable>
  )
}

/** What your initials say to a screen reader: Settings, and the daemon's state. */
export const accountLabel = (daemon: DaemonOverview | null) =>
  `Settings${daemon ? `, ${daemon.name} ${STATE[daemon.state].toLowerCase()}` : ''}`

/** Your initials, with a dot for the connection; opens Settings. */
function AccountButton({
  daemon,
  onPress,
  user
}: {
  daemon: DaemonOverview | null
  user?: { name: string } | null
  onPress?: () => void
}) {
  return (
    <Pressable
      accessibilityLabel={accountLabel(daemon)}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      testID="home-settings"
    >
      <AccountFace daemon={daemon} glass user={user} />
    </Pressable>
  )
}

/**
 * Your initials with the connection's dot. On its own glass in the screen's
 * header; bare in a system toolbar item, which brings its own.
 */
export function AccountFace({
  daemon,
  glass,
  user
}: {
  daemon: DaemonOverview | null
  user?: { name: string } | null
  glass?: boolean
}) {
  const theme = useTheme()
  const dot =
    daemon?.via === 'demo'
      ? theme.warning
      : daemon?.state === 'connected'
        ? theme.success
        : daemon?.state === 'connecting' || daemon?.state === 'reconnecting'
          ? theme.warning
          : theme.danger
  const face = user?.name ? (
    <PersonFace name={user.name} size={glass ? HIT - 6 : 32} />
  ) : (
    <Ionicons color={theme.text} name="person" size={20} />
  )

  return (
    <View>
      {glass ? (
        <Glass interactive radius={HIT / 2} style={styles.account}>
          {face}
        </Glass>
      ) : (
        face
      )}
      <View style={[styles.accountDot, { backgroundColor: dot, borderColor: theme.background }]} />
    </View>
  )
}

/** One conversation: face, name, time, and the last thing said or what is happening. */
function ConversationRow({
  conversation: c,
  onLongPress,
  onPress,
  selected
}: {
  conversation: ConversationSummary
  onPress: (c: ConversationSummary) => void
  onLongPress?: (pressed: Pressed) => void
  selected?: boolean
}) {
  const theme = useTheme()
  const { longPress, ref } = useLongPress(c, 'row', onLongPress)

  return (
    <Pressable
      accessibilityHint={c.kind === 'room' ? 'Opens the room' : 'Opens the conversation'}
      accessibilityLabel={[
        c.name,
        c.pinned ? 'pinned' : null,
        unreadLabel(c.unreadCount),
        conversationLine(c, theme).text,
        formatListTime(c.updatedAt)
      ]
        .filter(Boolean)
        .join(', ')}
      accessibilityRole="button"
      accessibilityState={selected ? { selected } : undefined}
      delayLongPress={350}
      onLongPress={longPress}
      onPress={() => onPress(c)}
      ref={ref}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? theme.pressed : selected ? theme.fill : 'transparent' }
      ]}
      testID={`${c.kind === 'bot' ? 'bot' : c.kind}-row-${c.id}`}
    >
      <RowBody conversation={c} selected={selected} />
    </Pressable>
  )
}

function RowBody({
  conversation: c,
  selected
}: {
  conversation: ConversationSummary
  selected?: boolean
}) {
  const theme = useTheme()
  const { color, text: line } = conversationLine(c, theme)
  const time = formatListTime(c.updatedAt)

  return (
    <>
      {c.kind === 'room' ? (
        <RoomFace
          discord={c.discord}
          members={c.members ?? []}
          name={c.name}
          outline={selected ? theme.fill : undefined}
          size={54}
          status={c.status}
        />
      ) : (
        <BotFace {...(c.face ?? { name: c.name })} size={54} status={c.status} />
      )}
      <View style={styles.rowBody}>
        <View style={styles.rowHead}>
          <Text numberOfLines={1} style={styles.rowName} variant="body">
            {c.name}
          </Text>
          {c.pinned ? (
            <Ionicons
              accessibilityLabel="Pinned"
              color={theme.faint}
              name="pin"
              size={13}
              testID={`pinned-${c.id}`}
            />
          ) : null}
          {time ? (
            <Text
              style={{ color: c.unreadCount ? theme.accent : theme.faint }}
              variant="footnote"
            >
              {time}
            </Text>
          ) : null}
        </View>
        {line || c.unreadCount ? (
          <View style={styles.rowFoot}>
            <Text
              numberOfLines={1}
              style={[styles.fill, color ? { color } : null]}
              tone="muted"
              variant="callout"
            >
              {line ?? ''}
            </Text>
            <CountBadge
              count={c.unreadCount ?? 0}
              label={unreadLabel(c.unreadCount) ?? undefined}
              testID={`unread-${c.id}`}
            />
          </View>
        ) : null}
      </View>
    </>
  )
}

/** "3 unread messages", or nothing. */
function unreadLabel(count = 0) {
  return count > 0 ? `${count} unread ${count === 1 ? 'message' : 'messages'}` : null
}

function roomLine(c: ConversationSummary) {
  const names = (c.members ?? []).map(m => m.name)

  return names.length ? `${names.join(', ')} and you` : 'No bots yet'
}

/** Bots waiting on you in a conversation between bots; each opens where it waits. */
function WaitingStrip({ bots, onOpen }: { bots: BotSummary[]; onOpen?: (id: string) => void }) {
  const theme = useTheme()

  if (!bots.length || !onOpen) {
    return null
  }

  return (
    <View style={styles.waiting} testID="home-waiting">
      {bots.map(bot => (
        <Pressable
          accessibilityRole="button"
          key={bot.id}
          onPress={() => onOpen(bot.id)}
          style={({ pressed }) => [
            styles.waitingRow,
            { backgroundColor: pressed ? theme.pressed : theme.fill }
          ]}
          testID={`pulse-${bot.id}`}
        >
          <BotFace {...bot} size={26} />
          <Text numberOfLines={1} style={styles.fill} variant="callout">
            {`${bot.name} is waiting for you`}
          </Text>
          <Text style={{ color: theme.waiting }} variant="subhead">
            Review
          </Text>
        </Pressable>
      ))}
    </View>
  )
}

function Empty({
  conversations,
  daemon,
  loading,
  onNewBot,
  onSearch,
  primaryChoice,
  query,
  searching
}: HomeScreenProps & { query: string; searching: boolean }) {
  if (loading) {
    return null
  }

  if (query) {
    return searching ? (
      <EmptyState testID="home-searching" title="Searching…" />
    ) : (
      <EmptyState
        message={onSearch ? 'Try a name, a file or something that was said.' : undefined}
        testID="home-no-results"
        title={onSearch ? `Nothing matches "${query}"` : `No bots or rooms match "${query}"`}
      />
    )
  }

  if (conversations.length || daemon?.state === 'unauthorized') {
    return null
  }

  // Nothing has loaded from this daemon yet, so there is nothing to say about its bots.
  if (daemon && daemon.state !== 'connected') {
    return (
      <EmptyState
        mark
        message={`Your chats and rooms show here once ${daemon.name} answers.`}
        testID="home-waiting-daemon"
        title="Nothing loaded yet"
      />
    )
  }

  return (
    <EmptyState
      action={
        primaryChoice?.onAdd ? (
          <Button label="Add HexBot" onPress={primaryChoice.onAdd} testID="home-empty-primary" />
        ) : onNewBot ? (
          <Button label="Create a bot" onPress={onNewBot} testID="home-empty-create" />
        ) : null
      }
      mark
      testID="home-empty"
      title="No bots yet"
    />
  )
}

const styles = StyleSheet.create({
  account: { alignItems: 'center', height: HIT, justifyContent: 'center', width: HIT },
  accountDot: {
    borderRadius: 6,
    borderWidth: 2,
    bottom: 0,
    height: 12,
    position: 'absolute',
    right: 0,
    width: 12
  },
  banner: { paddingBottom: 4, paddingHorizontal: 16, paddingTop: 4 },
  daemonName: { alignItems: 'center', flexDirection: 'row', gap: 4, maxWidth: '100%' },
  dock: {
    alignItems: 'center',
    bottom: 0,
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 8
  },
  fill: { flex: 1 },
  float: { left: 0, position: 'absolute', right: 0 },
  floatTop: { top: 0 },
  fullWidth: { width: '100%' },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
    minHeight: HIT + 8,
    paddingHorizontal: 16
  },
  headerCenter: { alignItems: 'center', flex: 1, minWidth: 0 },
  headerSpacer: { width: HIT },
  // The menu lifts a row as a card inset 8 from each edge; this keeps its content in place.
  liftedRow: { paddingHorizontal: 8 },
  list: { flexGrow: 1 },
  menu: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    elevation: 16,
    minWidth: 220,
    overflow: 'hidden',
    left: 16,
    position: 'absolute',
    shadowColor: '#000',
    shadowOffset: { height: 10, width: 0 },
    shadowOpacity: 0.18,
    shadowRadius: 28
  },
  pinnedFace: {
    alignItems: 'center',
    borderRadius: 18,
    gap: 6,
    paddingBottom: 10,
    paddingTop: 12,
    width: '33.333%'
  },
  pinnedFaces: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    paddingBottom: 4,
    paddingHorizontal: 8
  },
  pinnedName: { maxWidth: '100%', paddingHorizontal: 6 },
  pinnedCount: { position: 'absolute', right: -6, top: -4 },
  menuItem: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 16,
    minHeight: HIT + 4,
    paddingHorizontal: 16
  },
  // A rounded tile inset from the edge, as a row in the desktop's list.
  row: {
    alignItems: 'center',
    borderCurve: 'continuous',
    borderRadius: radius.tile,
    flexDirection: 'row',
    gap: 14,
    marginHorizontal: 8,
    minHeight: 76,
    paddingHorizontal: 10,
    paddingVertical: 10
  },
  rowBody: { flex: 1, gap: 3, minWidth: 0 },
  rowHead: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  rowFoot: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  rowName: { flex: 1, fontWeight: '500' },
  search: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: 8,
    height: 52,
    paddingLeft: 18,
    paddingRight: 8
  },
  searchInput: { flex: 1, fontSize: 17, height: 52 },
  shrink: { flexShrink: 1 },
  waiting: { gap: 8, paddingBottom: 6, paddingHorizontal: 16 },
  waitingRow: {
    alignItems: 'center',
    borderRadius: 16,
    flexDirection: 'row',
    gap: 10,
    minHeight: HIT,
    paddingHorizontal: 12
  }
})
