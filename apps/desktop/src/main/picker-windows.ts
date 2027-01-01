import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { screen, type Rectangle } from 'electron'
import { macWindows } from './mac-window'

const run = promisify(execFile)
type WindowRect = Rectangle & { id: number; name: string }

// EnumWindows returns top-level windows front to back. DWM's visible frame
// excludes invisible resize borders and uses physical screen coordinates.
const enumerate = `
Add-Type -TypeDefinition '
using System;
using System.Runtime.InteropServices;
public class Picker {
  public delegate bool Visit(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int key, [Out] int[] data, int size);
  public static void List() {
    EnumWindows((h,p) => {
      var r = new int[4];
      if (IsWindowVisible(h) && !IsIconic(h) &&
          (DwmGetWindowAttribute(h, 14, r, 4) != 0 || r[0] == 0) &&
          DwmGetWindowAttribute(h, 9, r, 16) == 0)
        Console.WriteLine("{0} {1} {2} {3} {4}", h.ToInt64(), r[0], r[1], r[2]-r[0], r[3]-r[1]);
      return true;
    }, IntPtr.Zero);
  }
}'
[Picker]::List()
`

async function windowsRects(): Promise<WindowRect[]> {
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const { stdout } = await run(
    powershell,
    ['-NoProfile', '-NonInteractive', '-Command', enumerate],
    {
      windowsHide: true,
      timeout: 5000
    }
  )
  return stdout
    .trim()
    .split(/\r?\n/)
    .flatMap(line => {
      const [id, x, y, width, height] = line.split(' ').map(Number)
      if (!id || x === undefined || y === undefined || !width || !height) return []
      return [{ id, name: '', ...screen.screenToDipRect(null, { x, y, width, height }) }]
    })
}

export function x11Rect(info: string, scale: number): Rectangle | undefined {
  if (!/Map State:\s+IsViewable/.test(info)) return
  const read = (key: string) => Number(info.match(new RegExp(key + ': +(-?[0-9]+)'))?.[1]) / scale
  const x = read('Absolute upper-left X')
  const y = read('Absolute upper-left Y')
  const width = read('Width')
  const height = read('Height')
  if (![x, y, width, height].every(Number.isFinite)) throw new Error('Unknown window bounds')
  return { x, y, width, height }
}

async function x11Rects(scale: number) {
  const options = { timeout: 2000, env: { ...process.env, LC_ALL: 'C' } }
  const { stdout } = await run('/usr/bin/xprop', ['-root', '_NET_CLIENT_LIST_STACKING'], options)
  // X11 lists client windows bottom first. Skip minimized and hidden desktops.
  const ids = (stdout.match(/0x[\da-f]+/gi) ?? []).reverse()
  const results: WindowRect[] = []
  for (let i = 0; i < ids.length; i += 12) {
    const batch = await Promise.all(
      ids.slice(i, i + 12).map(async id => {
        const info = await run('/usr/bin/xwininfo', ['-id', id, '-stats'], options)
        const rect = x11Rect(info.stdout, scale)
        return rect ? [{ ...rect, id: Number(id), name: '' }] : []
      })
    )
    results.push(...batch.flat())
  }
  return results
}

export const canListWindows =
  process.platform === 'darwin' ||
  process.platform === 'win32' ||
  (process.platform === 'linux' &&
    !process.env.WAYLAND_DISPLAY &&
    process.env.XDG_SESSION_TYPE !== 'wayland')

async function visibleWindows(scale: number): Promise<WindowRect[]> {
  if (process.platform === 'win32') return windowsRects()
  if (process.platform === 'darwin') {
    const { windows } = await macWindows()
    return windows.map(w => ({
      x: w.X,
      y: w.Y,
      width: w.Width,
      height: w.Height,
      id: w.id,
      name: w.name
    }))
  }
  return canListWindows ? x11Rects(scale) : []
}

export async function windowBounds(bounds: Rectangle, scale: number) {
  try {
    const windows = await visibleWindows(scale)
    return windows.flatMap(w => {
      const x = Math.max(w.x - bounds.x, 0)
      const y = Math.max(w.y - bounds.y, 0)
      const width = Math.min(w.x + w.width - bounds.x, bounds.width) - x
      const height = Math.min(w.y + w.height - bounds.y, bounds.height) - y
      return width > 0 && height > 0 ? [{ x, y, width, height, id: w.id, name: w.name }] : []
    })
  } catch {
    return [] // Drag selection is still available when window lookup fails.
  }
}
