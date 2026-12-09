import {
  Bell,
  CircleAlert,
  CircleHelp,
  Ellipsis,
  type LucideIcon,
  TriangleAlert,
  X
} from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '../../../components/ui/button'
import { Menu } from '../../../components/ui/menu'
import { cn } from '../../../lib/cn'

import { type Notice, type NoticeTone, sortNotices } from './notice'

const TONES: Record<NoticeTone, { icon: LucideIcon; text: string }> = {
  accent: { icon: CircleHelp, text: 'text-accent' },
  danger: { icon: CircleAlert, text: 'text-danger' },
  info: { icon: Bell, text: 'text-foreground' },
  warning: { icon: TriangleAlert, text: 'text-warning' }
}

/** What the stack draws: never empty. */
type Notices = [Notice, ...Notice[]]

const iconOf = (notice: Notice) => notice.icon ?? TONES[notice.tone].icon

const roleOf = (notice: Notice) => (notice.tone === 'danger' ? 'alert' : 'status')

const roundButton =
  'hex-focus grid size-6 shrink-0 place-items-center rounded-full text-muted transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.06] hover:text-foreground'

function Dismiss({ notice, className }: { notice: Notice; className?: string }) {
  return notice.onDismiss ? (
    <button
      aria-label="Dismiss"
      className={cn(roundButton, className)}
      onClick={notice.onDismiss}
      title="Dismiss"
      type="button"
    >
      <X size={14} />
    </button>
  ) : null
}

function More({ notice, className }: { notice: Notice; className?: string }) {
  return notice.menu?.length ? (
    <Menu
      items={notice.menu}
      trigger={
        <button aria-label="More" className={cn(roundButton, className)} type="button">
          <Ellipsis size={14} />
        </button>
      }
    />
  ) : null
}

function Actions({ notice, className }: { notice: Notice; className?: string }) {
  return notice.actions?.length ? (
    <div className={cn('flex flex-wrap gap-2', className)}>
      {notice.actions.map(action => (
        <Button
          className="rounded-full"
          key={action.label}
          onClick={action.onSelect}
          size="sm"
          variant={action.primary ? 'secondary' : 'ghost'}
        >
          {action.label}
        </Button>
      ))}
    </div>
  ) : null
}

/**
 * The card: what happened, what to do about it, and the buttons that do it.
 * Flat on solid colour; only the icon carries the tone.
 */
function NoticeCard({
  notice,
  className,
  header
}: {
  notice: Notice
  className?: string
  /** Extra controls in the title row, before More and Dismiss. */
  header?: React.ReactNode
}) {
  const tone = TONES[notice.tone]
  const Icon = iconOf(notice)

  return (
    <div
      className={cn(
        'relative flex flex-col gap-1 rounded-[18px] border border-border bg-surface py-2.5 pr-2 pl-3.5',
        className
      )}
      data-testid={notice.testId ?? 'notice'}
      data-tone={notice.tone}
      role={roleOf(notice)}
    >
      <div className="flex min-h-6 items-start gap-2">
        <Icon aria-hidden className={cn('mt-[3px] shrink-0', tone.text)} size={15} />
        <span className="line-clamp-2 min-w-0 flex-1 font-medium">{notice.title}</span>
        <span className="flex shrink-0 items-center gap-0.5">
          {header}
          <More notice={notice} />
          <Dismiss notice={notice} />
        </span>
      </div>
      {notice.detail ? (
        <p className="line-clamp-3 pr-2 pl-[23px] text-[length:var(--text-secondary)] break-words text-muted">
          {notice.detail}
        </p>
      ) : null}
      <Actions className="pt-1.5 pb-0.5 pl-[23px]" notice={notice} />
    </div>
  )
}

/** The most urgent card; "N more" lists them all. */
function NoticeStack({ notices }: { notices: Notices }) {
  const [open, setOpen] = useState(false)
  const [front, ...rest] = notices

  // Down to one card, the list closes.
  useEffect(() => {
    if (!rest.length) {
      setOpen(false)
    }
  }, [rest.length])

  if (open && rest.length) {
    return (
      <div className="hex-fade mx-auto flex max-w-[36rem] flex-col gap-1.5">
        <button
          className="hex-focus mr-1 self-end rounded-full bg-foreground/[0.07] px-3 py-1 text-[length:var(--text-meta)] font-medium text-muted hover:text-foreground"
          onClick={() => setOpen(false)}
          type="button"
        >
          Show less
        </button>
        {/* Many notices scroll here, under Show less, instead of rising off the screen. */}
        <div
          aria-label="All notices"
          className="flex max-h-[min(50dvh,28rem)] flex-col gap-1.5 overflow-y-auto overscroll-contain"
          role="group"
        >
          {notices.map(notice => (
            <NoticeCard className="shrink-0" key={notice.id} notice={notice} />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-[36rem]">
      <NoticeCard
        header={
          rest.length ? (
            <button
              className="hex-focus mr-1 rounded-full bg-foreground/[0.07] px-2 py-0.5 text-[length:var(--text-meta)] font-medium text-muted hover:text-foreground"
              onClick={() => setOpen(true)}
              type="button"
            >
              {rest.length} more
            </button>
          ) : null
        }
        key={front.id}
        notice={front}
      />
    </div>
  )
}

/**
 * The one place a chat shows notices: just above the composer. The most
 * urgent card shows; "N more" lists them all.
 */
export function NoticeDock({ notices }: { notices: Notice[] }) {
  const [first, ...rest] = sortNotices(notices)

  if (!first) {
    return null
  }

  return (
    <section aria-label="Notices" className="relative mb-2" data-testid="notice-dock">
      <NoticeStack notices={[first, ...rest]} />
    </section>
  )
}
