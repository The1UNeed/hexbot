import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    {
      name: 'fork-source',
      load(id) {
        if (id.endsWith('?modulePath')) return 'export default ' + JSON.stringify(id.split('?')[0])
      }
    }
  ],
  define: {
    __HEXBOT_CRASH_URL__: '""',
    __HEXBOT_EDITION__: '"full"',
    __HEXBOT_CHANNEL__: '"stable"',
    __HEXBOT_POSTHOG_KEY__: '""'
  },
  test: {
    include: ['src/**/*.test.ts', 'e2e/daemon.test.ts']
  }
})
