/// <reference types="vitest/config" />

import { promisify } from 'node:util'
import { brotliCompress, constants, gzipSync } from 'node:zlib'

import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

import { webNotices } from '../../scripts/desktop/third-party-notices.mjs'

// `pnpm dev` (scripts/dev/run.mjs) serves the bundle from Vite and proxies the
// loopback daemon behind the same origin, so the browser signs in with the
// daemon's cookie flow exactly as it does on a daemon-served page.
const daemon = process.env.VITE_HEXBOT_ORIGIN?.replace(/\/+$/, '')

const brotli = promisify(brotliCompress)

// The daemon sends browsers the `.br` or `.gz` beside each hashed script and
// style (`ServeDir::precompressed_br`, `precompressed_gzip`); the app reads
// the plain files. Browsers take Brotli over HTTPS and from localhost only.
const precompressAssets = (): Plugin => ({
  apply: 'build',
  // After Vite's own post hooks, which still edit the CSS.
  generateBundle: {
    async handler(_, bundle) {
      await Promise.all(
        Object.values(bundle)
          .filter(file => /^assets\/.+\.(css|js)$/.test(file.fileName))
          .map(async file => {
            const source = Buffer.from(file.type === 'chunk' ? file.code : file.source)

            const params = {
              [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
              [constants.BROTLI_PARAM_SIZE_HINT]: source.length
            }

            const emit = (suffix: string, bytes: Buffer) =>
              this.emitFile({ fileName: file.fileName + suffix, source: bytes, type: 'asset' })

            emit('.gz', gzipSync(source, { level: 9 }))
            emit('.br', await brotli(source, { params }))
          })
      )
    },
    order: 'post'
  },
  name: 'hexbot-precompress-assets'
})

// KaTeX lists each font as woff2, woff and ttf. Every browser that runs this
// bundle takes the first, so the others would only fill the packages.
const woff2Only = (): Plugin => ({
  enforce: 'pre',
  name: 'hexbot-katex-woff2',
  transform(code, id) {
    if (!/katex\.min\.css(\?|$)/.test(id)) {
      return
    }

    const css = code.replace(/,\s*url\([^)]+\)\s*format\("(?:woff|truetype)"\)/g, '')

    if (css === code || /\.(woff|ttf)\b/.test(css)) {
      this.error('KaTeX lists its fonts another way now: update hexbot-katex-woff2.')
    }

    return { code: css, map: null }
  }
})

// The licenses of the npm packages bundled into the scripts, served beside
// them and shown in Settings, About, Licenses.
const thirdPartyNotices = (): Plugin => ({
  apply: 'build',
  async generateBundle() {
    this.emitFile({ fileName: 'third-party-notices.txt', source: await webNotices(), type: 'asset' })
  },
  name: 'hexbot-third-party-notices'
})

export default defineConfig({
  base: '/',
  plugins: [
    tanstackRouter({ target: 'react' }),
    react(),
    tailwindcss(),
    woff2Only(),
    precompressAssets(),
    thirdPartyNotices()
  ],
  server: {
    // As the daemon does: frames load only from this origin, so a bot's
    // visual cannot navigate its frame to another site. The app in dev also
    // frames the bots' computer from the local daemon's own port.
    headers: {
      'Content-Security-Policy': "frame-src 'self' blob: http://127.0.0.1:* http://localhost:*"
    },
    ...(daemon && {
      proxy: Object.fromEntries(
        ['/api', '/hexbot', '/login', '/auth'].map(prefix => [prefix, { target: daemon, ws: true }])
      )
    })
  },
  test: {
    // Token tests read tokens.css as text (`?raw`); other CSS stays out of tests.
    css: { include: [/tokens\.css/] },
    environment: 'jsdom',
    globals: true,
    // A context per file in shared processes: a new process and a new jsdom
    // for every file took longer than the tests themselves.
    pool: 'vmForks',
    setupFiles: './src/test/setup.ts',
    vmMemoryLimit: '1GB'
  }
})
