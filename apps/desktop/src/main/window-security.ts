import type { BrowserWindow, Event, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import { APP_ORIGIN } from './app-protocol'

export function isRendererUrl(value: string, devUrl?: string): boolean {
  try {
    const url = new URL(value)
    return (
      !url.username &&
      !url.password &&
      ((url.protocol === 'hexbot-app:' && url.host === new URL(APP_ORIGIN).host) ||
        (!!devUrl &&
          ['http:', 'https:'].includes(url.protocol) &&
          url.origin === new URL(devUrl).origin))
    )
  } catch {
    return false
  }
}

export function isTrustedSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
  window: BrowserWindow | null,
  devUrl?: string
): boolean {
  return (
    !!window &&
    !window.isDestroyed() &&
    event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    isRendererUrl(event.senderFrame.url, devUrl)
  )
}

/**
 * Whether a page may use the microphone, for Voice: Hexbot's own page, in the
 * main frame, for sound alone. Electron allows everything unless told
 * otherwise, and the window also holds frames with bots' visuals.
 */
export function microphoneAllowed(
  request: { isMainFrame: boolean; media: readonly string[]; url: string },
  devUrl?: string
): boolean {
  return (
    request.isMainFrame &&
    request.media.length > 0 &&
    request.media.every(kind => kind === 'audio') &&
    isRendererUrl(request.url, devUrl)
  )
}

/**
 * Holds the window's microphone and camera to `microphoneAllowed`. Every
 * other permission stays as Electron has it, which is to allow it.
 */
export function guardMicrophone(contents: WebContents, devUrl?: string): void {
  contents.session.setPermissionRequestHandler((from, permission, callback, details) => {
    if (permission !== 'media') return callback(true)
    callback(
      from === contents &&
        microphoneAllowed(
          {
            isMainFrame: details.isMainFrame,
            media: ('mediaTypes' in details && details.mediaTypes) || [],
            url: details.requestingUrl
          },
          devUrl
        )
    )
  })
}

export function guardWindow(
  contents: WebContents,
  openExternal: (url: string) => Promise<void>,
  devUrl?: string
): void {
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url)
      if (['http:', 'https:'].includes(target.protocol))
        void openExternal(target.href).catch(() => {})
    } catch {
      /* Invalid links stay closed. */
    }
    return { action: 'deny' }
  })
  const blockNavigation = (event: Event, url: string): void => {
    if (!isRendererUrl(url, devUrl)) event.preventDefault()
  }
  contents.on('will-navigate', blockNavigation)
  contents.on('will-redirect', blockNavigation)
  contents.on('will-attach-webview', event => event.preventDefault())
}
