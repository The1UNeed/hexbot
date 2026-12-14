// Build-time constants defined in electron.vite.config.ts (and, for unit
// tests, in vitest.config.ts).
declare const __HEXBOT_CRASH_URL__: string
declare const __HEXBOT_POSTHOG_KEY__: string
declare const __HEXBOT_EDITION__: string
declare const __HEXBOT_CHANNEL__: 'stable' | 'nightly' | 'dev'

// Electron Vite bundles a separate entry for a fork and inlines raw assets.
declare module '*?modulePath' {
  const path: string
  export default path
}

declare module '*?raw' {
  const text: string
  export default text
}
