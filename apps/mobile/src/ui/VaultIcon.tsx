import { Ionicons } from '@expo/vector-icons'
import { useState } from 'react'
import { Image, StyleSheet, View } from 'react-native'

import type { VaultItem } from '../../../web/src/lib/types'
import { initials, showsLetters, tileHue } from '../../../web/src/lib/vault'

import { Text } from './Text'
import { useTheme } from './theme'

/**
 * What a vault item shows beside its title, as on the desktop
 * (`apps/web/src/components/vault-icon.tsx`): its site's own icon, kept in
 * the vault; else, for a login or an API key, the first two letters of its
 * title on a tile of its own colour; and for an SSH key or an identity,
 * what it is.
 */
export function VaultIcon({
  icons,
  item,
  size = 32
}: {
  icons: Record<string, string>
  item: Pick<VaultItem, 'icon' | 'title' | 'type'>
  size?: number
}) {
  const theme = useTheme()
  const source = item.icon ? icons[item.icon] : undefined
  const [broken, setBroken] = useState<string | undefined>(undefined)
  const box = { borderRadius: size / 4, height: size, width: size }

  if (source && broken !== source) {
    return (
      <View style={[styles.box, box, styles.icon, { borderColor: theme.hairline }]}>
        <Image
          accessibilityIgnoresInvertColors
          onError={() => setBroken(source)}
          resizeMode="contain"
          source={{ uri: source }}
          style={{ height: size - 6, width: size - 6 }}
        />
      </View>
    )
  }

  if (showsLetters(item)) {
    const hue = tileHue(item.title)
    const dark = theme.scheme === 'dark'

    return (
      <View
        style={[
          styles.box,
          box,
          { backgroundColor: dark ? `hsl(${hue}, 32%, 27%)` : `hsl(${hue}, 60%, 89%)` }
        ]}
      >
        <Text
          style={{
            color: dark ? `hsl(${hue}, 48%, 84%)` : `hsl(${hue}, 48%, 32%)`,
            fontSize: size * 0.41,
            fontWeight: '500'
          }}
        >
          {initials(item.title)}
        </Text>
      </View>
    )
  }

  return (
    <View style={[styles.box, box, { backgroundColor: theme.inset }]}>
      <Ionicons
        color={theme.muted}
        name={
          item.type === 'identity' || item.type === 'person'
            ? 'id-card-outline'
            : item.type === 'ssh_key'
              ? 'terminal-outline'
              : item.type === 'secure_note'
                ? 'book-outline'
                : item.type === 'credit_card'
                  ? 'card-outline'
                  : item.type === 'password'
                    ? 'key-outline'
                    : 'document-text-outline'
        }
        size={size / 2}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  icon: { backgroundColor: '#ffffff', borderWidth: StyleSheet.hairlineWidth }
})
