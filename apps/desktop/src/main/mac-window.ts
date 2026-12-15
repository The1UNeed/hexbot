import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, nativeImage } from 'electron'

const run = promisify(execFile)
type MacWindow = {
  id: number
  pid: number
  layer: number
  name: string
  title: string
  path?: string | null
  X: number
  Y: number
  Width: number
  Height: number
}

// Core Graphics returns visible windows front to back, in the same point
// coordinates as Electron. Read the active app before bringing Hexbot forward.
const LOOKUP = `
ObjC.import("CoreGraphics")
ObjC.import("AppKit")
const active = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier
const menuBar = $.CGWindowLevelForKey($.kCGMainMenuWindowLevelKey)
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)))
const windows = list.filter(w => w.kCGWindowLayer >= 0 && w.kCGWindowLayer < menuBar && w.kCGWindowAlpha > 0).map(w => {
  const pid = w.kCGWindowOwnerPID
  const owner = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
  const path = owner.isNil() || owner.bundleURL.isNil() ? null : ObjC.unwrap(owner.bundleURL.path)
  return { ...w.kCGWindowBounds, id: w.kCGWindowNumber, pid, path, layer: w.kCGWindowLayer,
    name: w.kCGWindowOwnerName, title: w.kCGWindowName || "" }
})
JSON.stringify({ active, windows })
`

export async function macWindows(): Promise<{ active: number; windows: MacWindow[] }> {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LOOKUP], {
    timeout: 3000
  })
  return JSON.parse(stdout)
}

export function windowToCapture(windows: MacWindow[], active: number, target: 'active' | 'recent') {
  // When the + menu is open Hexbot itself is in front. A shortcut, however,
  // must never silently capture a different app if the active one has no window.
  return windows.find(
    w =>
      w.layer === 0 &&
      (target === 'active' ? w.pid === active : w.pid !== process.pid) &&
      w.Width > 40 &&
      w.Height > 40 &&
      w.id > 0
  )
}

export async function captureMacWindow(target: 'active' | 'recent') {
  const { windows, active } = await macWindows()
  const window = windowToCapture(windows, active, target)
  if (!window) throw new Error('No window to capture')

  // Request exactly one window by ID. Never fall back to a display crop,
  // which could include other apps, or replace the user's clipboard.
  const dir = await mkdtemp(join(tmpdir(), 'hexbot-window-'))
  try {
    const file = join(dir, 'window.png')
    await run('/usr/sbin/screencapture', ['-x', '-o', '-l', String(window.id), '-t', 'png', file], {
      timeout: 15000
    })
    let image = nativeImage.createFromPath(file)
    if (image.isEmpty()) throw new Error('Could not capture this window')
    const { width, height } = image.getSize()
    const scale = Math.min(2560 / width, 1600 / height)
    if (scale < 1) {
      image = image.resize({ width: Math.round(width * scale), height: Math.round(height * scale) })
    }
    const icon = window.path && (await app.getFileIcon(window.path).catch(() => undefined))
    return {
      app: window.name,
      title: window.title,
      icon: icon ? icon.toDataURL() : undefined,
      image: image.toDataURL()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
