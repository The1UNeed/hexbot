import { Ionicons } from '@expo/vector-icons'
import { Image, StyleSheet, View } from 'react-native'
import Svg, { Path, SvgXml } from 'react-native-svg'

import { BRAND_ICONS } from '../../../web/src/lib/connector-icons'

import { BRAND_LOGOS } from './brandLogos'
import { BRAND_LOGO_XML } from './brandMarkup'

import { useTheme } from './theme'

type IconName = keyof typeof Ionicons.glyphMap

/** The web app's lucide glyphs (`glyph:<name>`), as the nearest Ionicon. */
const GLYPHS: Record<string, IconName> = {
  'at-sign': 'at-outline',
  'book-open': 'book-outline',
  bot: 'hardware-chip-outline',
  bug: 'bug-outline',
  calendar: 'calendar-outline',
  'calendar-check': 'calendar-outline',
  'chart-pie': 'pie-chart-outline',
  clapperboard: 'videocam-outline',
  'clipboard-check': 'clipboard-outline',
  code: 'code-slash-outline',
  contact: 'person-circle-outline',
  'file-spreadsheet': 'grid-outline',
  'file-text': 'document-text-outline',
  'file-type': 'document-outline',
  film: 'film-outline',
  flask: 'flask-outline',
  'folder-search': 'folder-open-outline',
  footprints: 'footsteps-outline',
  moon: 'moon-outline',
  'heart-pulse': 'pulse-outline',
  dumbbell: 'barbell-outline',
  flame: 'flame-outline',
  route: 'walk-outline',
  scale: 'scale-outline',
  'git-pull-request': 'git-pull-request-outline',
  globe: 'globe-outline',
  heart: 'heart-outline',
  hexagon: 'cube-outline',
  image: 'image-outline',
  inbox: 'file-tray-outline',
  'layout-template': 'albums-outline',
  'list-checks': 'checkbox-outline',
  mail: 'mail-outline',
  'map-pin': 'location-outline',
  'message-circle': 'chatbubble-outline',
  mic: 'mic-outline',
  monitor: 'desktop-outline',
  music: 'musical-notes-outline',
  network: 'git-network-outline',
  newspaper: 'newspaper-outline',
  notebook: 'journal-outline',
  package: 'cube-outline',
  palette: 'color-palette-outline',
  'pen-line': 'create-outline',
  presentation: 'easel-outline',
  quote: 'chatbox-ellipses-outline',
  'scan-search': 'scan-outline',
  scissors: 'cut-outline',
  search: 'search-outline',
  server: 'server-outline',
  'server-cog': 'cog-outline',
  'shield-alert': 'shield-outline',
  smartphone: 'phone-portrait-outline',
  sparkles: 'sparkles-outline',
  'square-terminal': 'terminal-outline',
  'sticky-note': 'document-text-outline',
  tag: 'pricetag-outline',
  users: 'people-outline',
  wand: 'color-wand-outline',
  wrench: 'construct-outline'
}

/**
 * A plugin's icon, as the web app draws it: a brand's own logo on white, another brand's glyph on its colour, or a plain glyph.
 */
export function PluginIcon({ icon, size = 28 }: { icon: string; size?: number }) {
  const theme = useTheme()
  const brand = BRAND_ICONS[icon]

  // The owner's own file, whole and in its own colours on white: sized
  // inside the tile with clear space around it, so the tile never crops it.
  // An app icon is a full square meant to be rounded, so it fills the tile.
  if (brand?.logo && (BRAND_LOGOS[icon] || BRAND_LOGO_XML[icon])) {
    const inner = brand.tile ? size : Math.round(size * 0.7)
    return (
      <View
        style={[
          styles.box,
          box(size),
          {
            backgroundColor: '#ffffff',
            borderColor: theme.hairline,
            borderWidth: StyleSheet.hairlineWidth,
            overflow: 'hidden'
          }
        ]}
      >
        {BRAND_LOGOS[icon] ? (
          <Image
            resizeMode="contain"
            source={BRAND_LOGOS[icon]}
            style={{ height: inner, width: inner }}
          />
        ) : (
          <SvgXml height={inner} width={inner} xml={BRAND_LOGO_XML[icon]!} />
        )}
      </View>
    )
  }

  if (brand?.path) {
    return (
      <View style={[styles.box, box(size), { backgroundColor: brand.color }]}>
        <Svg fill={brand.ink ?? '#ffffff'} height={16} viewBox="0 0 24 24" width={16}>
          <Path d={brand.path} />
        </Svg>
      </View>
    )
  }

  return (
    <View style={[styles.box, box(size), { backgroundColor: theme.fill }]}>
      <Ionicons
        color={theme.text}
        name={GLYPHS[icon.replace(/^glyph:/, '')] ?? 'server-outline'}
        size={16}
      />
    </View>
  )
}

const box = (size: number) => ({ borderRadius: size * 0.29, height: size, width: size })

const styles = StyleSheet.create({
  box: { alignItems: 'center', borderRadius: 8, height: 28, justifyContent: 'center', width: 28 }
})
