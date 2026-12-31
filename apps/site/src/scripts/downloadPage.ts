// Start the download for this computer, then show what to do next: the Hexbot
// Installer when one is published for it, the full package otherwise. Without
// a script the page offers the first build and lists the rest.
import type { DownloadChoice } from '../lib/downloadChoices'
import { detectTarget, type Target } from '../lib/detectPlatform'
import { testflightUrl } from '../lib/downloads'

const title = document.querySelector<HTMLElement>('#dl-title')
const sub = document.querySelector<HTMLElement>('#dl-sub')
const primary = document.querySelector<HTMLAnchorElement>('#dl-primary')
const label = document.querySelector<HTMLElement>('#dl-primary-label')
const iphone = document.querySelector<HTMLElement>('#dl-iphone')
const android = document.querySelector<HTMLAnchorElement>('#dl-android a')
const steps = document.querySelector<HTMLElement>('#dl-steps')

async function architecture(): Promise<{ architecture?: string; bitness?: string } | undefined> {
  try {
    const data = (navigator as Navigator & { userAgentData?: { getHighEntropyValues(hints: string[]): Promise<{ architecture?: string; bitness?: string }> } }).userAgentData
    return await data?.getHighEntropyValues(['architecture', 'bitness'])
  } catch {
    return undefined
  }
}

function renderer(): string | undefined {
  try {
    const gl = document.createElement('canvas').getContext('webgl')
    const info = gl?.getExtension('WEBGL_debug_renderer_info')
    return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : undefined
  } catch {
    return undefined
  }
}

function show(target: Target) {
  if (!title || !sub || !primary || !label) return
  if (target === 'ios') {
    title.textContent = 'Hexbot for iPhone is on TestFlight.'
    sub.textContent = 'Anyone can install it through TestFlight. Then pair it with Hexbot on your Mac, Linux computer or server.'
    primary.href = testflightUrl
    primary.removeAttribute('download')
    label.textContent = 'Get it on TestFlight'
    if (iphone) iphone.hidden = true
    return
  }
  if (target === 'android' && android) {
    title.textContent = 'Hexbot for Android'
    sub.textContent = 'Download the app, open the file to install it, then pair it with Hexbot on your Mac, Linux computer or server.'
    primary.href = android.href
    label.textContent = 'Download the APK'
    android.parentElement!.hidden = true
    if (steps) steps.hidden = true
    return
  }
  const builds: DownloadChoice[] = JSON.parse(primary.dataset.builds ?? '[]')
  const build = builds.find(build => build.key === target)
  if (target === 'other' || !build) {
    title.textContent = 'Install Hexbot on another computer.'
    sub.textContent = 'There is no download for this one yet. Install Hexbot on a computer listed below, then open it here in a browser.'
    primary.hidden = true
    if (steps) steps.hidden = true
    return
  }
  const name = build.name
  const kind = build.kind
  const os = target === 'linux' ? 'linux' : target === 'win-x64' ? 'win' : 'mac'
  primary.href = build.url
  for (const element of document.querySelectorAll<HTMLElement>('[data-os], [data-for]'))
    element.hidden = (!!element.dataset.os && element.dataset.os !== os) || (!!element.dataset.for && element.dataset.for !== kind)
  title.textContent = 'Thanks for downloading Hexbot'
  sub.textContent = kind === 'installer'
    ? `The Hexbot Installer for ${name} should begin downloading.`
    : `Your download for ${name} should begin automatically.`
  label.textContent = 'Download again'
  // The file is served as a download, so the page stays put. A click, not
  // location.assign, so analytics.ts counts it as an automatic download.
  setTimeout(() => {
    primary.dataset.trigger = 'auto'
    primary.click()
    delete primary.dataset.trigger
  }, 600)
}

// Copy buttons start hidden, so without a script the command is plain selectable text.
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-copy]')) {
  const status = button.querySelector('span') ?? button
  if (!navigator.clipboard) continue
  button.hidden = false
  let reset: ReturnType<typeof setTimeout> | undefined
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy ?? '')
      status.textContent = 'Copied'
    } catch {
      status.textContent = 'Select and copy'
    }
    clearTimeout(reset)
    reset = setTimeout(() => { status.textContent = 'Copy' }, 2000)
  })
}

if (primary) architecture().then(arch => show(detectTarget({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, ...arch, renderer: renderer() })))
