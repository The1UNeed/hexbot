import {
  AtSign,
  BookOpen,
  Bot,
  Bug,
  Calendar,
  CalendarCheck,
  ChartPie,
  Clapperboard,
  ClipboardCheck,
  Code,
  Contact,
  Dumbbell,
  FileSpreadsheet,
  FileText,
  FileType,
  Film,
  Flame,
  FlaskConical,
  FolderSearch,
  Footprints,
  GitPullRequest,
  Globe,
  Heart,
  HeartPulse,
  Hexagon,
  Image,
  Inbox,
  LayoutTemplate,
  ListChecks,
  type LucideIcon,
  Mail,
  MapPin,
  MessageCircle,
  Mic,
  Monitor,
  Moon,
  Music,
  Network,
  Newspaper,
  Notebook,
  Package,
  Palette,
  PenLine,
  Presentation,
  Quote,
  Route,
  Scale,
  ScanSearch,
  Scissors,
  Search,
  Server,
  ServerCog,
  ShieldAlert,
  Smartphone,
  Sparkles,
  SquareTerminal,
  StickyNote,
  Tag,
  Users,
  Wand,
  Wrench
} from 'lucide-react'

import { BRAND_LOGOS } from '../../lib/brand-logos'
import { cn } from '../../lib/cn'
import { BRAND_ICONS } from '../../lib/connector-icons'

const GLYPHS: Record<string, LucideIcon> = {
  'at-sign': AtSign,
  'book-open': BookOpen,
  bot: Bot,
  bug: Bug,
  calendar: Calendar,
  'calendar-check': CalendarCheck,
  'chart-pie': ChartPie,
  clapperboard: Clapperboard,
  'clipboard-check': ClipboardCheck,
  code: Code,
  contact: Contact,
  'file-spreadsheet': FileSpreadsheet,
  'file-text': FileText,
  'file-type': FileType,
  film: Film,
  flask: FlaskConical,
  'folder-search': FolderSearch,
  footprints: Footprints,
  moon: Moon,
  'heart-pulse': HeartPulse,
  dumbbell: Dumbbell,
  flame: Flame,
  route: Route,
  scale: Scale,
  'git-pull-request': GitPullRequest,
  globe: Globe,
  heart: Heart,
  hexagon: Hexagon,
  image: Image,
  inbox: Inbox,
  'layout-template': LayoutTemplate,
  'list-checks': ListChecks,
  mail: Mail,
  'map-pin': MapPin,
  'message-circle': MessageCircle,
  mic: Mic,
  monitor: Monitor,
  music: Music,
  network: Network,
  newspaper: Newspaper,
  notebook: Notebook,
  package: Package,
  palette: Palette,
  'pen-line': PenLine,
  presentation: Presentation,
  quote: Quote,
  'scan-search': ScanSearch,
  scissors: Scissors,
  search: Search,
  server: Server,
  'server-cog': ServerCog,
  'shield-alert': ShieldAlert,
  smartphone: Smartphone,
  sparkles: Sparkles,
  'square-terminal': SquareTerminal,
  'sticky-note': StickyNote,
  tag: Tag,
  users: Users,
  wand: Wand,
  wrench: Wrench
}

/**
 * A 28px rounded square for a plugin row: the brand glyph in white on the
 * brand colour, or a neutral lucide glyph (`glyph:search`, `glyph:bug`,
 * ...) for rows that front several providers or name no brand.
 */
export function ConnectorIcon({ className, icon }: { className?: string; icon: string }) {
  const brand = BRAND_ICONS[icon]
  const box = 'inline-flex size-7 shrink-0 items-center justify-center rounded-control'

  const logo = brand?.logo ? BRAND_LOGOS[icon] : undefined

  // The owner's own file, whole and in its own colours on white: sized
  // inside the tile with clear space around it, so the tile never crops it.
  // An app icon is a full square meant to be rounded, so it fills the tile.
  if (logo) {
    return (
      <span aria-hidden className={cn(box, 'overflow-hidden border border-border bg-white', className)}>
        <img
          alt=""
          className={brand?.tile ? 'size-full' : 'size-[70%] object-contain'}
          draggable={false}
          src={logo}
        />
      </span>
    )
  }

  if (brand?.path) {
    return (
      <span aria-hidden className={cn(box, className)} style={{ backgroundColor: brand.color }}>
        <svg fill={brand.ink ?? '#ffffff'} height="16" viewBox="0 0 24 24" width="16">
          <path d={brand.path} />
        </svg>
      </span>
    )
  }

  const Glyph = GLYPHS[icon.replace(/^glyph:/, '')] ?? Server

  return (
    <span aria-hidden className={cn(box, 'bg-surface-3 text-foreground', className)}>
      <Glyph size={16} />
    </span>
  )
}
