import {
  mixHex,
  readableVisualColors,
  visualBaseCss,
  visualSizeScript
} from '../../../web/src/lib/visual-style'
import type { Palette } from '../ui/theme'

// The policy matches the daemon-served client's isolated visual frame.
export const visualPolicy =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh https://fonts.googleapis.com; font-src data: https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://fonts.gstatic.com; img-src data: blob:; media-src data: blob:; connect-src data: blob:; worker-src blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"

/** The page keeps the same colours in the transcript and the expanded sheet. */
function visualVariables(theme: Palette) {
  return readableVisualColors({
    '--background': theme.surface,
    '--foreground': theme.text,
    '--muted': theme.muted,
    '--surface': mixHex(theme.surface, theme.text, 0.04) ?? theme.fill,
    '--surface-2': mixHex(theme.surface, theme.text, 0.1) ?? theme.fill,
    '--border': mixHex(theme.surface, theme.text, 0.12) ?? theme.hairline,
    '--accent': theme.accent,
    '--accent-foreground': theme.onAccent,
    '--success': theme.success,
    '--danger': theme.danger,
    '--warning': theme.warning,
    '--info': theme.info,
    ...Object.fromEntries(theme.chart.map((color, i) => [`--chart-${i + 1}`, color])),
    '--radius': '12px',
    '--font-sans': 'system-ui, -apple-system, sans-serif',
    '--font-mono': 'ui-monospace, Menlo, monospace'
  })
}

export interface VisualFrameProps {
  background?: string
  document: string
  title: string
  onHeight?: (height: number) => void
  nestedScrollEnabled?: boolean
}

// The native bridge takes strings. The sandboxed iframe posts to its parent.
const measure = `<script>(function () {
  var post = function (message) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(message))
    else if (parent !== window) parent.postMessage(message, '*')
  }
  ${visualSizeScript}
})()</script>`

/** A page may request a height, never an app action. */
export function visualHeight(message: unknown): number | undefined {
  if (typeof message === 'string') {
    try {
      message = JSON.parse(message)
    } catch {
      return
    }
  }
  const data = message as { method?: unknown; params?: { height?: unknown } } | null
  const height = data?.params?.height
  if (
    data?.method === 'ui/notifications/size-changed' &&
    typeof height === 'number' &&
    Number.isFinite(height) &&
    height > 0
  ) {
    return Math.ceil(height)
  }
}

/**
 * The document the WebView loads: the policy, the theme and the defaults ahead
 * of the bot's page, so the page's own styles and scripts come after and win.
 * The page is not wrapped in a body of ours: a whole document the bot wrote
 * keeps its own head and body, and a fragment works too, since the parser
 * opens html, head and body around it.
 */
export function visualDocument(html: string, theme: Palette, inline = false) {
  // The inline frame is already inset to line up with the title.
  const padding = inline ? '' : 'body{padding:16px}'
  const css = Object.entries(visualVariables(theme))
    .filter(([k, v]) => /^--[\w-]+$/.test(k) && !/[<>{};]/.test(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
  const page = html.replace(/^\s*<!doctype[^>]*>/i, '')
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${visualPolicy}"><style>:root{${css}}</style><style>html{color-scheme:${theme.scheme === 'dark' ? 'dark' : 'light'};-webkit-text-size-adjust:100%;text-size-adjust:100%}${visualBaseCss}${padding}</style>${inline ? measure : ''}${page}`
}
