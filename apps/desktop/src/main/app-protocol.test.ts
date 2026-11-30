import { describe, expect, it } from 'vitest'
import { appResponseHeaders, frameNavigationAllowed, resolveAppRequest } from './app-protocol'

const root = '/bundle'
const files = new Set(['/bundle/index.html', '/bundle/assets/app.js', '/bundle/assets/app.css'])
const exists = (file: string) => files.has(file)

describe('resolveAppRequest', () => {
  it('serves existing assets with their mime type', () => {
    expect(resolveAppRequest('/assets/app.js', root, exists)).toEqual({
      file: '/bundle/assets/app.js',
      mime: 'text/javascript; charset=utf-8'
    })
  })
  it('falls back to index.html for nested routes', () => {
    expect(resolveAppRequest('/b/scout/s/abc', root, exists).file).toBe('/bundle/index.html')
  })
  it('falls back to index.html for missing assets and never escapes the root', () => {
    expect(resolveAppRequest('/../../etc/passwd', root, exists).file).toBe('/bundle/index.html')
    expect(resolveAppRequest('/assets/missing.js', root, exists).file).toBe('/bundle/index.html')
  })
})

describe('appResponseHeaders', () => {
  it('gives app pages the app policy and leaves the visual frame its own', () => {
    expect(
      appResponseHeaders('/bundle/index.html', 'text/html; charset=utf-8', root)[
        'content-security-policy'
      ]
    ).toContain("script-src 'self'")
    expect(
      appResponseHeaders('/bundle/visual-frame.html', 'text/html; charset=utf-8', root)
    ).not.toHaveProperty('content-security-policy')
    expect(
      appResponseHeaders('/bundle/assets/app.js', 'text/javascript; charset=utf-8', root)
    ).not.toHaveProperty('content-security-policy')
  })
})

describe('frameNavigationAllowed', () => {
  const screen = `/hexbot/computer/${'a1'.repeat(32)}/viewer/`

  it("lets a frame load a bot's computer screen from a daemon", () => {
    expect(
      frameNavigationAllowed(`http://127.0.0.1:9119${screen}`, 'hexbot-app://app/b/owl', '')
    ).toBe(true)
    expect(
      frameNavigationAllowed(`https://abc.connect.hexbot.app${screen}`, 'hexbot-app://app/b/owl')
    ).toBe(true)
    expect(
      frameNavigationAllowed('http://127.0.0.1:9119/hexbot/computer/x/viewer/', 'hexbot-app://app/')
    ).toBe(false)
    expect(
      frameNavigationAllowed(
        `http://127.0.0.1:9119${screen}?data=x`.replace('/viewer/', '/other/'),
        'hexbot-app://app/'
      )
    ).toBe(false)
  })
  it('keeps a frame showing a visual on the visual frame page', () => {
    expect(
      frameNavigationAllowed(
        `https://evil.example${screen}`,
        'hexbot-app://app/b/owl',
        'hexbot-app://app/visual-frame.html'
      )
    ).toBe(false)
  })

  it('lets a frame show a PDF blob the page made, never from a visual or another origin', () => {
    expect(frameNavigationAllowed('blob:hexbot-app://app/5f1e', 'hexbot-app://app/b/owl')).toBe(
      true
    )
    expect(
      frameNavigationAllowed('blob:http://localhost:5173/5f1e', 'http://localhost:5173/b/owl')
    ).toBe(true)
    expect(frameNavigationAllowed('blob:https://evil.example/5f1e', 'hexbot-app://app/b/owl')).toBe(
      false
    )
    expect(
      frameNavigationAllowed('blob:hexbot-app://user@app/5f1e', 'hexbot-app://app/b/owl')
    ).toBe(false)
    expect(
      frameNavigationAllowed(
        'blob:hexbot-app://app/5f1e',
        'hexbot-app://app/b/owl',
        'hexbot-app://app/visual-frame.html'
      )
    ).toBe(false)
    expect(
      frameNavigationAllowed('blob:hexbot-app://app/5f1e', 'hexbot-app://app/b/owl', '', [
        'hexbot-app://app/visual-frame.html',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(false)
  })

  it("lets Chromium's built-in PDF viewer render inside an own PDF blob, never elsewhere", () => {
    const pdfExt = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai'
    const viewer = `${pdfExt}/index.html`
    const stream = `${pdfExt}/4683f2e8-9c2e-4e94-8bed-17b39b78e908`

    // Packaged app: PDF content frame inside viewer inside own blob iframe.
    expect(
      frameNavigationAllowed(stream, 'hexbot-app://app/b/owl', '', [
        viewer,
        'blob:hexbot-app://app/5f1e',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(true)
    // Dev server with a fragment on the PDF blob URL.
    expect(
      frameNavigationAllowed(stream, 'http://localhost:5173/b/owl', '', [
        viewer,
        'blob:http://localhost:5173/5f1e#page=2',
        'http://localhost:5173/b/owl'
      ])
    ).toBe(true)
    // Viewer host frame itself and non-UUID paths are not allowed through will-frame-navigate.
    expect(
      frameNavigationAllowed(viewer, 'hexbot-app://app/b/owl', '', [
        'blob:hexbot-app://app/5f1e',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(false)
    expect(
      frameNavigationAllowed(`${pdfExt}/other.html`, 'hexbot-app://app/b/owl', '', [
        viewer,
        'blob:hexbot-app://app/5f1e',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(false)

    // Refused outside an own blob, from a visual, for other extensions, or with credentials/ports.
    expect(
      frameNavigationAllowed(stream, 'hexbot-app://app/b/owl', '', ['hexbot-app://app/b/owl'])
    ).toBe(false)
    expect(
      frameNavigationAllowed(viewer, 'hexbot-app://app/b/owl', '', [
        'hexbot-app://app/visual-frame.html',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(false)
    expect(
      frameNavigationAllowed(stream, 'hexbot-app://app/b/owl', '', [
        viewer,
        'blob:hexbot-app://app/5f1e',
        'hexbot-app://app/visual-frame.html',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(false)
    expect(
      frameNavigationAllowed(stream, 'hexbot-app://app/b/owl', '', [
        viewer,
        'blob:https://evil.example/5f1e',
        'hexbot-app://app/b/owl'
      ])
    ).toBe(false)
    expect(
      frameNavigationAllowed(
        'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/4683f2e8-9c2e-4e94-8bed-17b39b78e908',
        'hexbot-app://app/b/owl',
        '',
        [viewer, 'blob:hexbot-app://app/5f1e', 'hexbot-app://app/b/owl']
      )
    ).toBe(false)
    expect(
      frameNavigationAllowed(
        `${pdfExt}:80/4683f2e8-9c2e-4e94-8bed-17b39b78e908`,
        'hexbot-app://app/b/owl',
        '',
        [viewer, 'blob:hexbot-app://app/5f1e', 'hexbot-app://app/b/owl']
      )
    ).toBe(false)
  })

  it('lets frames load only the visual frame from the app origin', () => {
    expect(
      frameNavigationAllowed('hexbot-app://app/visual-frame.html', 'hexbot-app://app/b/owl')
    ).toBe(true)
    expect(
      frameNavigationAllowed('http://localhost:5173/visual-frame.html', 'http://localhost:5173/')
    ).toBe(true)
    expect(
      frameNavigationAllowed('https://example.com/?data=secret', 'hexbot-app://app/b/owl')
    ).toBe(false)
    expect(frameNavigationAllowed('hexbot-app://app/', 'hexbot-app://app/b/owl')).toBe(false)
    expect(frameNavigationAllowed('not a url', 'hexbot-app://app/')).toBe(false)
    expect(frameNavigationAllowed('hexbot-app://evil/visual-frame.html', 'hexbot-app://app/')).toBe(
      false
    )
    expect(frameNavigationAllowed('file:///visual-frame.html', 'hexbot-app://app/')).toBe(false)
    expect(
      frameNavigationAllowed('http://localhost:5174/visual-frame.html', 'http://localhost:5173/')
    ).toBe(false)
  })
})
