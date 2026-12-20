import { CreditCard, FileText, IdCard, KeySquare, Notebook, SquareTerminal } from 'lucide-react'
import { type CSSProperties, useState } from 'react'

import { cn } from '../lib/cn'
import type { VaultItem } from '../lib/types'
import { initials, showsLetters, tileHue } from '../lib/vault'

/**
 * What a vault item shows beside its title: its site's own icon, which the
 * daemon fetched once and keeps in the vault; else, for a login or an API
 * key, the first two letters of its title on a tile of its own colour; and
 * for an SSH key or an identity, what it is.
 */
export function VaultIcon({
  className,
  icons,
  item
}: {
  className?: string
  icons: Record<string, string>
  item: Pick<VaultItem, 'icon' | 'title' | 'type'>
}) {
  const source = item.icon ? icons[item.icon] : undefined
  const [broken, setBroken] = useState<string | undefined>(undefined)
  const box = cn('grid size-8 shrink-0 place-items-center overflow-hidden rounded-[8px]', className)

  if (source && broken !== source) {
    return (
      <span className={cn(box, 'bg-white ring-1 ring-foreground/[0.06]')}>
        <img
          alt=""
          className="size-full object-contain p-[3px]"
          draggable={false}
          onError={() => setBroken(source)}
          src={source}
        />
      </span>
    )
  }

  if (showsLetters(item)) {
    return (
      <span
        aria-hidden
        className={cn(box, 'hex-tile text-[13px] font-medium tracking-[-0.01em]')}
        style={{ '--hex-tile-hue': tileHue(item.title) } as CSSProperties}
      >
        {initials(item.title)}
      </span>
    )
  }

  const Glyph =
    item.type === 'identity' || item.type === 'person'
      ? IdCard
      : item.type === 'ssh_key'
        ? SquareTerminal
        : item.type === 'secure_note'
          ? Notebook
          : item.type === 'credit_card'
            ? CreditCard
            : item.type === 'password'
              ? KeySquare
              : FileText

  return (
    <span aria-hidden className={cn(box, 'bg-foreground/[0.07] text-muted')}>
      <Glyph size={16} />
    </span>
  )
}
