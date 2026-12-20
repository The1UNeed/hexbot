import { BrowserWindow, screen } from 'electron'
import {
  AVATAR_COLORS,
  AVATAR_SHAPES,
  ballTransform,
  CAPSULE_EYE,
  eyePlacements,
  eyeTransform
} from '../../../web/src/lib/face-geometry'

// Cua controls the system pointer. Show its owner alongside it without
// sending coordinates through the daemon, grabbing focus or changing input.
let panel: BrowserWindow | undefined
let suspended: BrowserWindow | undefined
let idle: NodeJS.Timeout | undefined

export function hideComputerCursor() {
  clearTimeout(idle)
  if (panel && !panel.isDestroyed()) panel.destroy()
  panel = undefined
  suspended = undefined
}

/** Keep the original fade deadline while a screenshot or window list is taken. */
export function suspendComputerCursor() {
  const win = panel
  if (!win || win.isDestroyed()) return
  suspended = win
  win.hide()
  return () => {
    if (suspended !== win || win.isDestroyed()) return
    suspended = undefined
    if (!win.webContents.isLoading()) win.showInactive()
  }
}

export function cursorPage(face: { color?: string; shape?: string; png?: string }) {
  const color =
    AVATAR_COLORS.find(c => c.id === face.color) ?? AVATAR_COLORS.find(c => c.id === 'blue')!
  const shape = AVATAR_SHAPES.find(s => s.id === face.shape) ?? AVATAR_SHAPES[0]!
  const eyes = eyePlacements('working')
    .map(eye => `<path d="${CAPSULE_EYE}" transform="${eyeTransform(eye)}"/>`)
    .join('')
  const photo =
    typeof face.png === 'string' && /^iVBORw0KGgo[A-Za-z0-9+/=]{1,40000}$/.test(face.png)
  // All SVG comes from the local palette. Only a bounded PNG can be supplied.
  const icon = photo
    ? `<img src="data:image/png;base64,${face.png}">`
    : `<svg viewBox="0 0 100 100"><path d="${shape.path}" fill="${color.value}" stroke="white" stroke-width="6"/>
       <g transform="${ballTransform(shape.ball)}" fill="${color.eyes ?? 'white'}">${eyes}</g></svg>`
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
    <style>
      body{margin:0;overflow:hidden;filter:drop-shadow(0 2px 2px #0005)}
      svg,img{position:absolute;top:22px;left:22px;width:30px;height:30px}
      img{border-radius:50%;outline:2px solid white}
      svg:first-child{top:0;left:0}
      @media(prefers-reduced-motion:no-preference){body{animation:appear 140ms ease-out,fade 200ms 2300ms forwards}
        @keyframes appear{from{opacity:0;transform:translate(-3px,-3px)}}@keyframes fade{to{opacity:0}}}
    </style><body><svg viewBox="0 0 24 24"><path fill="${color.value}" stroke="white" stroke-width="2"
      d="M4.5 3.2 20.4 10a.9.9 0 0 1-.1 1.7l-6.6 1.9-2 6.5a.9.9 0 0 1-1.7.1L3.2 4.5a.9.9 0 0 1 1.3-1.3Z"/></svg>${icon}`
}

export async function showComputerCursor(face: unknown) {
  hideComputerCursor()
  if (!face || typeof face !== 'object') return
  const { x, y } = screen.getCursorScreenPoint()
  const win = new BrowserWindow({
    x: x + 1,
    y: y + 1,
    width: 60,
    height: 60,
    show: false,
    transparent: true,
    frame: false,
    focusable: false,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    webPreferences: { sandbox: true, javascript: false, partition: 'hexbot-pointer' }
  })
  panel = win
  win.setIgnoreMouseEvents(true)
  if (process.platform === 'win32') win.setContentProtection(true)
  idle = setTimeout(hideComputerCursor, 2600)
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(cursorPage(face)))
  if (win === panel && win !== suspended && !win.isDestroyed()) win.showInactive()
}
