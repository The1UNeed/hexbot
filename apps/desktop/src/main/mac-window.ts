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
  regular: boolean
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
  const regular = !owner.isNil() && owner.activationPolicy === $.NSApplicationActivationPolicyRegular
  const path = owner.isNil() || owner.bundleURL.isNil() ? null : ObjC.unwrap(owner.bundleURL.path)
  return { ...w.kCGWindowBounds, id: w.kCGWindowNumber, pid, path, regular, layer: w.kCGWindowLayer,
    name: w.kCGWindowOwnerName, title: w.kCGWindowName || "" }
})
JSON.stringify({ active, windows })
`

// screencapture can fail for an obscured window. Core Graphics can read its
// backing image directly, still restricted to the exact same window ID.
const CAPTURE_WINDOW = `
ObjC.import("AppKit")
ObjC.import("CoreGraphics")
function run([id, file]) {
  const image = $.CGWindowListCreateImage($.CGRectNull, $.kCGWindowListOptionIncludingWindow,
    Number(id), $.kCGWindowImageBoundsIgnoreFraming)
  if (!image || !Number($.CGImageGetWidth(image))) throw Error("Window is unavailable")
  const bitmap = $.NSBitmapImageRep.alloc.initWithCGImage(image)
  const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary)
  if (!png.writeToFileAtomically(file, true)) throw Error("Could not save the window")
}
`

export async function macWindows(): Promise<{ active: number; windows: MacWindow[] }> {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LOOKUP], {
    timeout: 3000
  })
  return JSON.parse(stdout)
}

type WindowTarget = 'active' | 'recent' | 'external'

export function windowToCapture(windows: MacWindow[], active: number, target: WindowTarget) {
  // When the + menu is open Hexbot itself is in front. A shortcut, however,
  // must never silently capture a different app if the active one has no window.
  return windows.find(
    w =>
      // Floating notes use NSFloatingWindowLevel (3), as do some system overlays.
      (w.layer === 0 || (w.layer === 3 && w.regular)) &&
      (target === 'recent' || w.pid === active) &&
      (target === 'active' || w.pid !== process.pid) &&
      w.Width > 40 &&
      w.Height > 40 &&
      w.id > 0
  )
}

export async function captureMacWindow(target: WindowTarget) {
  const { windows, active } = await macWindows()
  const window = windowToCapture(windows, active, target)
  if (!window) throw new Error('No window to capture')

  // Request exactly one window by ID. Never fall back to a display crop,
  // which could include other apps, or replace the user's clipboard.
  const dir = await mkdtemp(join(tmpdir(), 'hexbot-window-'))
  try {
    const file = join(dir, 'window.png')
    const id = String(window.id)
    const options = { timeout: 15000 }
    try {
      await run('/usr/sbin/screencapture', ['-x', '-o', '-l', id, '-t', 'png', file], options)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 1)) throw error
      await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CAPTURE_WINDOW, id, file], options)
    }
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
