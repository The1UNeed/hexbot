import { useNavigate, useParams, useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { Button } from '../components/ui/button'
import { Dialog } from '../components/ui/dialog'
import { getBridge } from '../lib/bridge'
import { Screenshot } from '../lib/screen'
import { useBots } from '../stores/bots'
import { connectionRead, useConnection } from '../stores/connection'
import { fileCommentsActions } from '../stores/file-comments'
import { sectionsActions } from '../stores/sections'
import { useUi } from '../stores/ui'

/** Capture before raising the app. A shortcut only adds to the draft. */
export function WindowShortcut() {
  const navigate = useNavigate()
  const router = useRouter()
  const { bot, section } = useParams({ strict: false })
  const [error, setError] = useState('')

  useEffect(() => {
    const screen = getBridge()?.screen

    if (!screen?.captureWindow) {
      return
    }

    return screen.onShortcut(async () => {
      const connection = connectionRead()
      const location = router.history.location
      const current = () => connection() && router.history.location === location
      const { daemon, status } = useConnection.getState()
      const { lastSection } = useUi.getState()
      const { byName, order } = useBots.getState()
      const last = lastSection?.daemon === daemon?.install_id ? lastSection?.bot : undefined
      const name = bot ?? (last && byName[last] ? last : order.find(id => byName[id]?.primary))

      if (status !== 'connected' || !name || !byName[name]) {
        setError('Open a bot’s chat before taking a screenshot.')
        await screen.showChat()

        return
      }

      try {
        const shot = await screen.captureWindow('active')

        if (!shot || !current()) {
          return
        }

        setError('')
        await screen.showChat()

        if (!current()) {
          return
        }

        // Keep the open composer mounted, including its text and other files.
        // From Settings or a read-only conversation, return to the bot's chat.
        const active =
          section &&
          !sectionsActions().byId[section]?.peer_bot &&
          useUi.getState().peerRoute !== section

        const chat = active ? section : (await sectionsActions().chat(name, current))?.id

        if (!chat || !current()) {
          return
        }

        useUi.getState().closeThread()

        if (chat !== section) {
          await navigate({ params: { bot: name, section: chat }, to: '/b/$bot/s/$section' })
        }

        if (connection() && router.state.matches.at(-1)?.params.section === chat) {
          fileCommentsActions().attach(chat, new Screenshot(shot))
        }
      } catch {
        if (current()) {
          setError(
            'Could not attach the active window. Check Screen Recording access and try again.'
          )
          await screen.showChat()
        }
      }
    })
  }, [bot, navigate, router, section])

  return error ? (
    <Dialog
      description={error}
      onOpenChange={() => setError('')}
      open
      title="Couldn’t attach the window"
    >
      <div className="flex justify-end p-4">
        <Button onClick={() => setError('')}>OK</Button>
      </div>
    </Dialog>
  ) : null
}
