import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { BrowserWindow, desktopCapturer, systemPreferences } from 'electron'
import { captureMacWindow } from './mac-window'

const run = promisify(execFile)
const foreground = `
Add-Type -Namespace Hexbot -Name Window -MemberDefinition '
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern System.IntPtr GetForegroundWindow();'
[Hexbot.Window]::GetForegroundWindow().ToInt64()
`

async function foregroundId() {
  if (process.platform === 'win32') {
    const powershell = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    )
    const { stdout } = await run(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', foreground],
      {
        windowsHide: true,
        timeout: 5000
      }
    )
    return Number(stdout.trim())
  }
  // An XWayland root can report a different app from the one in front.
  if (
    process.platform === 'linux' &&
    !process.env.WAYLAND_DISPLAY &&
    process.env.XDG_SESSION_TYPE !== 'wayland'
  ) {
    const { stdout } = await run('/usr/bin/xprop', ['-root', '_NET_ACTIVE_WINDOW'], {
      timeout: 2000
    })
    return Number(stdout.match(/0x[\da-f]+\s*$/i)?.[0])
  }
  return 0
}

/** Never guess from source order or substitute pixels from the whole display. */
export function activeSource(id: number, sources: Electron.DesktopCapturerSource[]) {
  const source = sources.find(item => item.id.startsWith(`window:${id}:`))
  if (!source || source.thumbnail.isEmpty()) throw new Error('Window unavailable')
  return {
    app: source.name,
    title: '',
    icon: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : undefined,
    image: source.thumbnail.toDataURL()
  }
}

export async function captureActiveWindow() {
  if (process.platform === 'darwin') {
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') return null
    return captureMacWindow('external')
  }
  const id = await foregroundId()
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    BrowserWindow.getAllWindows().some(win => win.getMediaSourceId().startsWith(`window:${id}:`))
  ) {
    return null
  }
  return activeSource(
    id,
    await desktopCapturer.getSources({
      types: ['window'],
      fetchWindowIcons: true,
      thumbnailSize: { width: 2560, height: 1600 }
    })
  )
}
