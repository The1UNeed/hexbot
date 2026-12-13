import { useNavigate, useParams } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { Button } from '../components/ui/button'
import { Dialog } from '../components/ui/dialog'
import { attachFile, attachmentRemove } from '../lib/api'
import { getBridge, type ScreenResult } from '../lib/bridge'
import { attachmentPrompt } from '../lib/media'
import { activeRpc } from '../lib/rpc'
import { screenFiles } from '../lib/screen'
import { useBots } from '../stores/bots'
import { connectionRead, useConnection } from '../stores/connection'
import { sectionsActions } from '../stores/sections'
import { transcriptActions } from '../stores/transcripts'
import { useUi } from '../stores/ui'

/** A separate submission so a shortcut never sends or replaces the draft
 * already in the chat. Reuse its upload, transcript and retry paths. */
async function sendSelection(result: ScreenResult, current: () => boolean) {
  const bot = result.bot

  if (!bot || !useBots.getState().byName[bot] || !current()) {
    return
  }

  const section = await sectionsActions().chat(bot, current)

  if (!section || !current()) {
    return
  }

  const { liveSessionId: session } = await sectionsActions().open(section.id)

  if (!current()) {
    return
  }

  if (!session) {
    throw new Error('Open this bot’s chat and try again.')
  }

  const files = screenFiles(result.images)
  const uploads: string[] = []
  const text = attachmentPrompt(result.text, files.length > 0)
  const { submitOrReopen } = await import('./conversation')

  try {
    for (const file of files) {
      if (!current()) {
        return
      }

      const { id } = await attachFile(session, file)

      if (typeof id !== 'string') {
        throw new Error('Update the daemon to send screenshots.')
      }

      uploads.push(id)
    }
  } catch (error) {
    if (current()) {
      for (const id of uploads) {
        void attachmentRemove(session, id)
      }
    }

    throw error
  }

  if (!current()) {
    return
  }

  const pending = transcriptActions().appendUserMessage(
    session,
    text,
    files.map((file, index) => ({
      id: uploads[index]!,
      kind: 'image',
      name: file.name,
      mime: file.type,
      size: file.size,
      dataUrl: result.images[index]
    }))
  )

  sectionsActions().markTouched(section.id, text)
  void submitOrReopen(session, section.id, text, {
    current,
    draft: {
      comments: [],
      files: files.map((file, index) => ({
        file,
        id: uploads[index]!,
        preview: result.images[index],
        upload: { state: 'waiting' }
      })),
      // A shortcut owns no saved chat draft, even if the words match.
      section: null,
      text: result.text
    },
    pending,
    uploads
  })

  return { bot, section: section.id }
}

export function QuickAsk() {
  const navigate = useNavigate()
  const { bot: active } = useParams({ strict: false }) as { bot?: string }
  const [error, setError] = useState('')
  useEffect(() => {
    const bridge = getBridge()
    const screen = bridge?.screen
    const pick = bridge?.pickScreen

    if (!screen || !pick) {
      return
    }

    return screen.onShortcut(async () => {
      const client = activeRpc()
      const connected = connectionRead()

      const current = () =>
        connected() &&
        client === activeRpc() &&
        useConnection.getState().daemon?.transcript_identity === true

      const { byName, order } = useBots.getState()

      try {
        if (!client || !order.length || useConnection.getState().status !== 'connected') {
          throw new Error('Connect to a daemon with a bot first.')
        }

        if (!current()) {
          throw new Error('Update the daemon to use the screenshot shortcut.')
        }

        const first = active && byName[active] ? active : order.find(name => byName[name]?.primary)
        const names = first ? [first, ...order.filter(name => name !== first)] : order

        const bots = names.map(name => {
          const { display_name, avatar, face } = byName[name]!

          return { display_name, name, avatar, face }
        })

        const result = await pick(bots)

        if (!result) {
          return
        }

        const params = await sendSelection(result, current)

        if (!params || !current()) {
          throw new Error('Your connection changed. Open the shortcut again.')
        }

        useUi.getState().closeThread()
        await navigate({ params, to: '/b/$bot/s/$section' })
        await screen.showChat()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        await screen.showChat()
      }
    })
  }, [active, navigate])

  return error ? (
    <Dialog
      description={error}
      onOpenChange={() => setError('')}
      open
      title="Couldn’t open the message"
    >
      <div className="flex justify-end p-4">
        <Button onClick={() => setError('')}>OK</Button>
      </div>
    </Dialog>
  ) : null
}
