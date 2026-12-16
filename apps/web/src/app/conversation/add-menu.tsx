import { Menu } from '@base-ui/react/menu'
import {
  ChevronRight,
  Folder,
  Laptop,
  Monitor,
  Paperclip,
  Plus,
  Puzzle,
  Scan,
  Sparkles
} from 'lucide-react'
import { useState } from 'react'

import { pluginsList, skillsList } from '../../lib/api'
import { getBridge } from '../../lib/bridge'
import { composerTools, type ComposerTools, toolRequest } from '../../lib/composer-tools'
import { pickScreen } from '../../lib/screen'
import { connectionRead } from '../../stores/connection'

const popup =
  'hex-glass-strong hex-menu-in max-h-[min(60vh,28rem)] min-w-[200px] max-w-[300px] overflow-y-auto rounded-[16px] p-1.5 text-foreground outline-none'

const row =
  'flex cursor-default items-center gap-3 rounded-[11px] px-3 py-2 text-[length:var(--text-body)] outline-none data-[highlighted]:bg-foreground/[0.07] data-[popup-open]:bg-foreground/[0.07]'

export function AddMenu({
  bot,
  onAttach,
  onRequest,
  onResource,
  onScreen,
  onError
}: {
  bot?: string
  onAttach: () => void
  onResource?: (kind: 'folder' | 'device') => void
  onRequest: (request: string) => void
  onScreen: (files: File[]) => void
  onError: (error: string) => void
}) {
  const [tools, setTools] = useState<ComposerTools>()
  const [failed, setFailed] = useState(false)

  const load = async () => {
    if (!bot) {
      return
    }

    const current = connectionRead()
    setFailed(false)
    setTools(undefined)

    try {
      const [list, { skills }] = await Promise.all([pluginsList(), skillsList(bot)])

      if (current()) {
        setTools(composerTools(bot, list, skills))
      }
    } catch {
      if (current()) {
        setFailed(true)
      }
    }
  }

  const screen = getBridge()?.screen

  const capture = async (target: 'pick' | 'recent') => {
    const current = connectionRead()
    onError('')

    try {
      const files = await pickScreen(target)

      if (current() && files.length) {
        onScreen(files)
      }
    } catch (error) {
      if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name)) {
        return
      }

      if (current()) {
        onError(
          target === 'recent'
            ? 'Could not attach the recent window. Open it and try again, or choose a window or area.'
            : 'Could not capture the screen. Check screen recording access and try again.'
        )
      }
    }
  }

  return (
    <Menu.Root
      onOpenChange={open => {
        if (open) {
          void load()
        }
      }}
    >
      <Menu.Trigger
        aria-label="Add files, screenshots, skills or plugins"
        className="hex-glass-press hex-focus grid size-[30px] shrink-0 place-items-center rounded-full bg-foreground/[0.06] text-foreground hover:bg-foreground/10"
        title="Add to message"
      >
        <Plus size={16} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="start" className="z-50" side="top" sideOffset={10}>
          <Menu.Popup className={popup}>
            <Menu.Item className={row} onClick={onAttach}>
              <Paperclip size={16} />
              Attach files
            </Menu.Item>
            {onResource && (
              <>
                <Menu.Item className={row} onClick={() => onResource('folder')}>
                  <Folder size={16} />
                  Share a folder
                </Menu.Item>
                <Menu.Item className={row} onClick={() => onResource('device')}>
                  <Laptop size={16} />
                  Choose a device
                </Menu.Item>
              </>
            )}
            {screen?.captureWindow && (
              <Menu.Item className={row} onClick={() => void capture('recent')}>
                <Monitor size={16} />
                Attach recent window
              </Menu.Item>
            )}
            {getBridge()?.pickScreen ||
            typeof navigator.mediaDevices?.getDisplayMedia === 'function' ? (
              <Menu.Item className={row} onClick={() => void capture('pick')}>
                {screen?.captureWindow ? <Scan size={16} /> : <Monitor size={16} />}
                {screen?.captureWindow ? 'Choose window or area…' : 'Attach screen'}
              </Menu.Item>
            ) : null}
            {bot ? <Menu.Separator className="my-1 h-px bg-foreground/[0.08]" /> : null}
            {bot &&
              (['skills', 'plugins'] as const).map(kind => (
                <Menu.SubmenuRoot key={kind}>
                  <Menu.SubmenuTrigger className={row}>
                    {kind === 'skills' ? <Sparkles size={16} /> : <Puzzle size={16} />}
                    {kind === 'skills' ? 'Skills' : 'Plugins'}
                    <ChevronRight className="ml-auto text-muted" size={14} />
                  </Menu.SubmenuTrigger>
                  <Menu.Portal>
                    <Menu.Positioner className="z-50" sideOffset={4}>
                      <Menu.Popup className={popup}>
                        {tools?.[kind].length ? (
                          tools[kind].map(name => (
                            <Menu.Item
                              className={row}
                              key={name}
                              onClick={() => onRequest(toolRequest(kind, name))}
                            >
                              <span className="truncate">{name}</span>
                            </Menu.Item>
                          ))
                        ) : (
                          <Menu.Item className={row + ' text-muted'} disabled>
                            {failed
                              ? 'Could not load tools'
                              : tools
                                ? `No ${kind} on for this bot`
                                : 'Loading…'}
                          </Menu.Item>
                        )}
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.SubmenuRoot>
              ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
