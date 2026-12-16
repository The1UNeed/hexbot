/** The frame follows the page's height up to this; taller pages scroll inside it. */
export const VISUAL_MAX_HEIGHT = 2000

/** Measuring the document's bounds lets collapsing sections shrink the frame too. */
export const visualSizeScript = `
  var height = -1
  var measure = function () {
    var next = Math.ceil(document.documentElement.getBoundingClientRect().height)
    if (next === height) return
    height = next
    post({ method: 'ui/notifications/size-changed', params: { height: next } })
  }
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(document.documentElement)
  addEventListener('load', measure)`

/** Mix two opaque hex colours like CSS color-mix(in srgb). */
export function mixHex(from: string, to: string, amount: number): null | string {
  const a = rgb(from)
  const b = rgb(to)

  if (!a || !b) {
    return null
  }

  return `#${a
    .map((value, i) =>
      Math.round(value + ((b[i] ?? value) - value) * amount)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`
}

function rgb(hex: string): null | number[] {
  // The production CSS build shortens colours such as #ffffff to #fff.
  const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex)?.[1]

  if (!digits) {
    return null
  }

  const full = digits.length === 3 ? digits.replace(/./g, '$&$&') : digits

  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16))
}

function luminance(hex: string): number | null {
  const channels = rgb(hex)?.map(channel => {
    const c = channel / 255

    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })

  return channels ? 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]! : null
}

/** Move the ink towards the theme text in 5% steps until it reads on every surface. */
function visualTextColor(
  color: string,
  text: string,
  surfaces: string[],
  minimum: number
): string {
  const backgrounds = surfaces.map(luminance).filter(value => value !== null)

  for (let step = 0; step < 20; step++) {
    const candidate = step === 0 ? color : mixHex(color, text, step / 20)

    if (!candidate) {
      return color
    }

    const ink = luminance(candidate)

    if (ink === null) {
      return color
    }

    if (
      backgrounds.every(bg => (Math.max(bg, ink) + 0.05) / (Math.min(bg, ink) + 0.05) >= minimum)
    ) {
      return candidate
    }
  }

  return text
}

/** Bots use series and status colours for small labels too. Leave unrelated CSS untouched. */
export function readableVisualColors(variables: Record<string, string>): Record<string, string> {
  const text = variables['--foreground']
  const background = variables['--background']

  if (!text || !background) {
    return variables
  }

  const surfaces = [
    background,
    variables['--surface'] ?? background,
    variables['--surface-2'] ?? background
  ]

  const colors = { ...variables }

  for (const [name, color] of Object.entries(variables)) {
    if (/^--(muted|success|warning|danger|info|chart-[1-6])$/.test(name)) {
      colors[name] = visualTextColor(color, text, surfaces, name === '--muted' ? 7 : 4.5)
    }
  }

  return colors
}

/**
 * Page defaults, before the page's own CSS: theme background, text and font,
 * no body margin, and scrollbars that stay visible. The frame grows with the
 * page, so a scroll area inside it is the only place content can hide; with
 * overlay scrollbars, a list capped by max-height spills sideways out of view
 * with nothing to show it is there. The frame's own scrollbar keeps the
 * system style, so it never takes width from the page it measures.
 */
export const visualBaseCss =
  'html{background:var(--background);color:var(--foreground);font:15px/1.55 var(--font-sans);-webkit-font-smoothing:antialiased}body{margin:0}' +
  // Low specificity so the bot's CSS and explicit SVG fills still win.
  '@media(max-width:480px){html{font-size:16px}}' +
  ':where(body){overflow-wrap:anywhere}' +
  ':where(h1,h2,h3,h4){line-height:1.25;margin-block:1em .4em}' +
  ':where(p,ul,ol){margin-block:.6em}' +
  ':where(body>:first-child){margin-top:0}:where(body>:last-child){margin-bottom:0}' +
  ':where(img,video){max-width:100%;height:auto}' +
  ':where(a:any-link){color:inherit;text-underline-offset:.15em}' +
  ':where(svg:not([fill])){fill:currentColor}' +
  ':where(code,pre){font-family:var(--font-mono)}' +
  ':where(table){border-collapse:collapse;font-variant-numeric:tabular-nums}' +
  ':where(th:not([align])){text-align:inherit}' +
  ':where(th,td){padding:6px 8px;border-bottom:1px solid var(--border)}' +
  ':not(:root)::-webkit-scrollbar{width:8px;height:8px}' +
  ':not(:root)::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--foreground) 30%,transparent);border-radius:4px}' +
  ':not(:root)::-webkit-scrollbar-track,:not(:root)::-webkit-scrollbar-corner{background:transparent}'
