import { AlertDialog as BaseAlertDialog } from '@base-ui/react/alert-dialog'
import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { type ReactNode, useRef } from 'react'

import { cn } from '../../lib/cn'

import { ScrollArea } from './scroll-area'

export interface DialogProps {
  /** A question that needs an answer: an alertdialog a click outside does not close. */
  alert?: boolean
  children: ReactNode
  className?: string
  description?: ReactNode
  /** Accessible name when there is no visible title. */
  label?: string
  onOpenChange?: (open: boolean) => void
  open?: boolean
  /**
   * The window scrolls its own content (the default). A window that lays out
   * and scrolls its own columns, as Settings does, passes false.
   */
  scroll?: boolean
  title?: ReactNode
  /** Rendered on the right of the title row. */
  toolbar?: ReactNode
}

/**
 * The one dialog: a glass window over the dimmed, blurred app. The popup only
 * positions; the inner surface carries the glass, the radius and the clip, so
 * the glass rim and shadow stay intact.
 */
export function Dialog({
  alert = false,
  children,
  className,
  description,
  label,
  onOpenChange,
  open,
  scroll = true,
  title,
  toolbar
}: DialogProps) {
  const popup = useRef<HTMLDivElement>(null)
  const Root = alert ? BaseAlertDialog.Root : BaseDialog.Root

  return (
    <Root onOpenChange={onOpenChange} open={open}>
      <BaseDialog.Portal>
        {/* Rendered for a dialog opened over another too, as a plugin's sheet
            is over Settings: without it the window below shows through the
            glass, sharp and undimmed. */}
        <BaseDialog.Backdrop
          className="hex-fade fixed inset-0 z-50 bg-black/25 backdrop-blur-md"
          forceRender
        />
        <BaseDialog.Popup
          aria-label={title ? undefined : label}
          className={cn(
            'hex-dialog hex-dialog-in @container fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 flex max-h-[85dvh] w-[min(36rem,92vw)] flex-col text-foreground outline-none',
            className
          )}
          // Questions focus the first (safe) answer. Other windows only focus
          // their first control when opened with the keyboard.
          initialFocus={openType => (alert || openType === 'keyboard' ? true : popup.current)}
          ref={popup}
        >
          {/* Clipped, never scrollable: focusing a hidden input placed outside
              the page's scroller would otherwise scroll the whole window. */}
          <div className="hex-glass-strong flex min-h-0 flex-1 flex-col overflow-clip rounded-[24px]">
            {scroll ? (
              // The title row floats over the content as the chat's header
              // does, so its actions stay in reach and nothing stops at a line.
              <ScrollArea
                className="flex-1"
                drag={false}
                hold
                top={
                  title || toolbar ? (
                    <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-1">
                      <div className="min-w-0">
                        {title ? (
                          <BaseDialog.Title className="text-[length:var(--text-heading)] font-semibold tracking-[-0.01em]">
                            {title}
                          </BaseDialog.Title>
                        ) : null}
                        {description ? (
                          <BaseDialog.Description className="mt-1 text-[length:var(--text-secondary)] text-muted">
                            {description}
                          </BaseDialog.Description>
                        ) : null}
                      </div>
                      {toolbar}
                    </div>
                  ) : undefined
                }
                viewportClassName="overflow-auto"
              >
                {children}
              </ScrollArea>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">{children}</div>
            )}
          </div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </Root>
  )
}
