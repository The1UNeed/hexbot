import './styles/tokens.css'

import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { FloatingBot } from './app/floating-bot'
import { ScreenPanel } from './app/screen-panel'
import { installCleanCopy } from './lib/clean-copy'
import { unlockSounds } from './lib/sounds'
import { routeTree } from './routeTree.gen'

installCleanCopy()

const router = createRouter({ routeTree })

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

const root = document.querySelector('#root')

if (!root) {
  throw new Error('Missing #root element')
}

if (window.hexbotPanel || window.hexbotBadge) {
  document.documentElement.style.background = 'transparent'
  document.body.style.background = 'transparent'
  createRoot(root).render(
    window.hexbotBadge ? (
      <FloatingBot badge={window.hexbotBadge} />
    ) : (
      <ScreenPanel panel={window.hexbotPanel!} />
    )
  )
} else {
  unlockSounds()
  createRoot(root).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>
  )
}
