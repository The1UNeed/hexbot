import { Ionicons } from '@expo/vector-icons'
import { StyleSheet, View } from 'react-native'

import { Button, IconButton } from './Button'
import { Text } from './Text'
import { radius, useTheme } from './theme'

export interface BannerProps {
  message: string
  testID: string
  tone?: 'danger' | 'info' | 'warning'
  title?: string
  actionLabel?: string
  onAction?: () => void
  /** Shows a close button at the end. */
  onDismiss?: () => void
}

/** An inline notice: what happened and what to do about it. Only the icon carries the tone. */
export function Banner({
  actionLabel,
  message,
  onAction,
  onDismiss,
  testID,
  title,
  tone = 'danger'
}: BannerProps) {
  const theme = useTheme()
  const color = theme[tone]
  const icon =
    tone === 'danger' ? 'alert-circle' : tone === 'warning' ? 'warning' : 'information-circle'

  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityRole={tone === 'danger' ? 'alert' : undefined}
      style={[styles.banner, { backgroundColor: theme.surface, borderColor: theme.hairline }]}
      testID={testID}
    >
      <Ionicons color={tone === 'info' ? theme.text : color} name={icon} size={20} style={styles.icon} />
      <View style={styles.body}>
        {title ? <Text variant="subhead">{title}</Text> : null}
        <Text variant="callout">{message}</Text>
        {actionLabel && onAction ? (
          <Button
            label={actionLabel}
            onPress={onAction}
            style={styles.action}
            testID={`${testID}-action`}
            variant="plain"
          />
        ) : null}
      </View>
      {onDismiss ? (
        <IconButton
          accessibilityLabel="Dismiss"
          color={theme.muted}
          icon="close"
          iconSize={18}
          onPress={onDismiss}
          size={28}
          style={styles.dismiss}
          testID={`${testID}-dismiss`}
        />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  action: { marginLeft: -12, marginTop: -4 },
  banner: {
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: 10,
    padding: 14
  },
  body: { flex: 1, gap: 2 },
  dismiss: { marginRight: -6, marginTop: -4 },
  icon: { marginTop: 1 }
})
