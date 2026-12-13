// The installer preview runs the real screens against a fake engine.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const require = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { chromium, expect } = require('@playwright/test')
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }
})

let browser
try {
  await server.listen()
  browser = await chromium.launch()

  // Linux display scaling can reduce the CSS viewport inside the 760 × 540 window.
  for (const scale of [1.7, 2]) {
    const width = Math.round(760 / scale)
    const height = Math.round(540 / scale)
    const page = await browser.newPage({ viewport: { width, height } })
    const next = page.getByRole('button', { name: 'Continue' })
    await page.goto(`${server.resolvedUrls.local[0]}?speed=0`)
    // Check before clicking, since Playwright can scroll a clipped button into view.
    await expect(next).toBeInViewport({ ratio: 1 })
    await next.click()

    await page.getByRole('radio', { name: 'Headless' }).click()
    for (const option of await page.getByRole('radio').all()) {
      expect(await option.evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true)
    }
    await expect(next).toBeInViewport({ ratio: 1 })
    await next.click()
    const install = page.getByRole('button', { name: 'Install Headless' })
    await expect(install).toBeInViewport({ ratio: 1 })
    await install.click()
    await expect(page.getByRole('button', { name: 'Done' })).toBeInViewport({ ratio: 1 })
    await page.getByRole('button', { name: 'Show pairing code' }).click()
    await expect(page.getByLabel('Pairing code', { exact: true })).toBeInViewport({ ratio: 1 })
    await page.close()
  }
} finally {
  await browser?.close()
  await server.close()
}
