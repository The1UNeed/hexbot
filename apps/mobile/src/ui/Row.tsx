import { Ionicons } from '@expo/vector-icons'
import {
  Children,
  type ComponentProps,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext
} from 'react'
import { Platform, Pressable, StyleSheet, Switch, View } from 'react-native'

import { withAlpha } from './Badge'
import { Text, type TextTone } from './Text'
import { HIT, radius, type TypeVariant, useTheme } from './theme'

/**
 * A settings page: rows, groups and fields take the desktop app's look, with
 * plain titles, a line of muted text under them, and fields that sit inside
 * their row instead of on a well of their own.
 */
export const PageLook = createContext(false)
/** Inside a group's panel, where a field is one row among others. */
export const InGroup = createContext(false)

/** A row's icon on a small rounded chip, as the desktop's settings rows. */
export function IconChip({
  color,
  name
}: {
  name: ComponentProps<typeof Ionicons>['name']
  color?: string
}) {
  const theme = useTheme()

  return (
    <View style={[styles.chip, { backgroundColor: withAlpha(theme.text, 0.06) }]}>
      <Ionicons color={color ?? withAlpha(theme.text, 0.75)} name={name} size={16} />
    </View>
  )
}

export interface RowProps {
  title: string
  testID: string
  subtitle?: string | null
  /** Small text at the top right, usually a time. */
  meta?: string | null
  leading?: ReactNode
  trailing?: ReactNode
  /** A chevron at the end, for rows that open another view. */
  chevron?: boolean
  /** For a row that opens in place: whether it is open. */
  expanded?: boolean
  onPress?: () => void
  onLongPress?: () => void
  destructive?: boolean
  disabled?: boolean
  selected?: boolean
  /** Lines of subtitle before it truncates. */
  subtitleLines?: number
  /** The subtitle's colour: muted unless it reports something wrong. */
  subtitleTone?: TextTone
  accessibilityLabel?: string
  accessibilityHint?: string
}

/** One list row: optional face or icon, a title, a line under it, and a time. */
export function Row({
  accessibilityHint,
  accessibilityLabel,
  chevron,
  destructive,
  disabled,
  expanded,
  leading,
  meta,
  onLongPress,
  onPress,
  selected,
  subtitle,
  subtitleLines = 1,
  subtitleTone = 'muted',
  testID,
  title,
  trailing
}: RowProps) {
  const theme = useTheme()
  const page = useContext(PageLook)
  const inGroup = useContext(InGroup)
  const label = accessibilityLabel ?? [title, subtitle, meta].filter(Boolean).join(', ')
  const interactive = !!(onPress || onLongPress)

  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={label}
      accessibilityRole={interactive ? 'button' : undefined}
      // A row that is not a button itself lets VoiceOver reach the controls in it.
      accessible={interactive || !trailing}
      accessibilityState={{ disabled: !!disabled, expanded, selected }}
      // A disabled ancestor also disables its trailing button on the web.
      disabled={disabled || (!interactive && !trailing)}
      onLongPress={onLongPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        !inGroup && styles.tile,
        {
          backgroundColor: pressed ? theme.pressed : selected && !inGroup ? theme.fill : 'transparent',
          opacity: disabled ? 0.45 : 1
        }
      ]}
      testID={testID}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.body}>
        <View style={styles.titleLine}>
          <Text
            numberOfLines={1}
            style={[
              styles.title,
              // On a page a row that does something, rather than opening, is tinted, as on iOS.
              page && interactive && !chevron && expanded === undefined && { color: theme.accent },
              destructive && { color: theme.danger }
            ]}
            variant={titleVariant(inGroup, !!subtitle && !page)}
          >
            {title}
          </Text>
          {meta ? (
            <Text numberOfLines={1} style={styles.meta} tone="muted" variant="footnote">
              {meta}
            </Text>
          ) : null}
        </View>
        {subtitle ? (
          <Text
            numberOfLines={page ? Math.max(subtitleLines, 2) : subtitleLines}
            tone={subtitleTone}
            variant={page || inGroup ? 'footnote' : 'callout'}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      {trailing}
      {chevron ? <Ionicons color={theme.faint} name="chevron-forward" size={18} /> : null}
      {expanded === undefined ? null : (
        <Ionicons
          color={theme.faint}
          name={expanded ? 'chevron-up' : 'chevron-down'}
          size={18}
        />
      )}
    </Pressable>
  )
}

export interface GroupProps {
  children: ReactNode
  /** A short sentence-case heading above the group. */
  title?: string
  /** A line of help under the group. */
  footer?: string
  /** Rounded inset panel (forms) or flush rows (lists on the home screen). */
  inset?: boolean
  /** Separator indent so lines start at the text, not the face. */
  separatorInset?: number
  testID?: string
}

/** Rows with hairlines between them, optionally inside a rounded panel. */
export function Group({
  children,
  footer,
  inset = true,
  separatorInset = 16,
  testID,
  title
}: GroupProps) {
  const theme = useTheme()
  const page = useContext(PageLook)
  const rows = Children.toArray(children).filter(isValidElement)
  const label = page ? styles.pageLabel : styles.groupTitle

  return (
    <View style={[styles.group, page && styles.pageGroup]} testID={testID}>
      {title ? (
        <Text
          accessibilityRole="header"
          style={[label, page && styles.pageTitle]}
          tone="muted"
          variant="footnote"
        >
          {title}
        </Text>
      ) : null}
      {rows.length === 0 ? null : (
        <View
          style={
            inset
              ? [
                  styles.panel,
                  { backgroundColor: theme.surface },
                  page && [styles.pagePanel, { borderColor: theme.chromeBorder }]
                ]
              : null
          }
        >
          <InGroup.Provider value={inset}>
            {rows.map((row, index) => (
              <Fragment key={row.key ?? index}>
                {/* Tiles in a flush list stand apart, as on the desktop; rows
                    in a card get a hairline between them. */}
                {index > 0 && inset ? (
                  <View
                    style={{
                      backgroundColor: theme.hairline,
                      height: StyleSheet.hairlineWidth,
                      marginLeft: separatorInset
                    }}
                  />
                ) : null}
                {row}
              </Fragment>
            ))}
          </InGroup.Provider>
        </View>
      )}
      {footer ? (
        <Text style={label} tone="muted" variant="footnote">
          {footer}
        </Text>
      ) : null}
    </View>
  )
}

export interface SwitchRowProps {
  title: string
  value: boolean
  onValueChange: (value: boolean) => void
  testID: string
  subtitle?: string | null
  leading?: ReactNode
  disabled?: boolean
}

/** A row that is a toggle; the whole row is the switch's label. */
export function SwitchRow({
  disabled,
  leading,
  onValueChange,
  subtitle,
  testID,
  title,
  value
}: SwitchRowProps) {
  const theme = useTheme()
  const inGroup = useContext(InGroup)

  return (
    <Pressable
      accessibilityLabel={subtitle ? `${title}, ${subtitle}` : title}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={[styles.row, !inGroup && styles.tile, { opacity: disabled ? 0.45 : 1 }]}
      testID={`${testID}-row`}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.body}>
        <Text variant={titleVariant(inGroup, false)}>{title}</Text>
        {subtitle ? (
          <Text tone="muted" variant="footnote">
            {subtitle}
          </Text>
        ) : null}
      </View>
      <Switch
        disabled={disabled}
        // As the desktop's switch: ink when on, a faint ink track when off,
        // and a thumb in the page colour.
        ios_backgroundColor={withAlpha(theme.text, 0.16)}
        onValueChange={onValueChange}
        testID={testID}
        thumbColor={theme.background}
        // react-native-web colours the on thumb separately (teal by default).
        {...(Platform.OS === 'web' ? { activeThumbColor: theme.background } : null)}
        trackColor={{ false: withAlpha(theme.text, 0.16), true: theme.ink }}
        value={value}
      />
    </Pressable>
  )
}

/** A row in a pick-one list, with a checkmark on the chosen one. */
export function ChoiceRow({
  disabled,
  leading,
  onPress,
  selected,
  subtitle,
  testID,
  title
}: {
  title: string
  selected: boolean
  onPress: () => void
  testID: string
  subtitle?: string | null
  leading?: ReactNode
  disabled?: boolean
}) {
  const theme = useTheme()
  const inGroup = useContext(InGroup)

  return (
    <Pressable
      accessibilityLabel={subtitle ? `${title}, ${subtitle}` : title}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        !inGroup && styles.tile,
        { backgroundColor: pressed ? theme.pressed : 'transparent', opacity: disabled ? 0.45 : 1 }
      ]}
      testID={testID}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.body}>
        <Text variant={titleVariant(inGroup, false)}>{title}</Text>
        {subtitle ? (
          <Text tone="muted" variant="footnote">
            {subtitle}
          </Text>
        ) : null}
      </View>
      <View
        style={[styles.check, { backgroundColor: selected ? theme.ink : theme.fill }]}
        testID={selected ? `${testID}-selected` : undefined}
      >
        {selected ? <Ionicons color={theme.onInk} name="checkmark" size={14} /> : null}
      </View>
    </Pressable>
  )
}

/** A row title: 15pt in a group's card, as the desktop's rows; 17pt on its own. */
function titleVariant(inGroup: boolean, strong: boolean): TypeVariant {
  if (inGroup) return strong ? 'subhead' : 'callout'
  return strong ? 'headline' : 'body'
}

const styles = StyleSheet.create({
  body: { flex: 1, gap: 2, justifyContent: 'center', minWidth: 0 },
  check: {
    alignItems: 'center',
    borderRadius: 11,
    height: 22,
    justifyContent: 'center',
    width: 22
  },
  chip: { alignItems: 'center', borderRadius: 9, height: 28, justifyContent: 'center', width: 28 },
  group: { gap: 6 },
  groupTitle: { paddingHorizontal: 16 },
  leading: { alignItems: 'center', justifyContent: 'center' },
  // The title keeps its room; the detail beside it gives way first, as in iOS Settings.
  meta: { flexShrink: 3, textAlign: 'right' },
  pageGroup: { gap: 8 },
  pageLabel: { paddingHorizontal: 4 },
  pagePanel: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  pageTitle: { fontWeight: '500' },
  panel: { borderRadius: radius.card, overflow: 'hidden' },
  // Inside a group's card, rows are as compact as the desktop's: one touch
  // target tall, with 15pt titles.
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
    minHeight: HIT,
    paddingHorizontal: 16,
    paddingVertical: 8
  },
  // On its own, a row is a rounded tile inset from the edge, as in the
  // desktop's lists.
  tile: {
    borderCurve: 'continuous',
    borderRadius: radius.tile,
    marginHorizontal: 8,
    minHeight: HIT + 8,
    paddingHorizontal: 10
  },
  title: { flexShrink: 1 },
  titleLine: {
    alignItems: 'baseline',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between'
  }
})
