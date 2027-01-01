import { useNavigate, useParams, useRouter, useRouterState } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'

import { Button } from '../components/ui/button'
import { Dialog } from '../components/ui/dialog'
import { nextMessageId } from '../lib/api'
import { botFace } from '../lib/avatar-builder'
import { getBridge } from '../lib/bridge'
import { moodForStatus } from '../lib/face'
import { Screenshot } from '../lib/screen'
import { useBots } from '../stores/bots'
import { connectionRead, useConnection } from '../stores/connection'
import { fileCommentsActions } from '../stores/file-comments'
import { knownChat, sectionsActions } from '../stores/sections'
import { useUi } from '../stores/ui'
import { visualsActions } from '../stores/visuals'

import { currentDraft } from './conversation/interrupted-draft'

/** The keyboard shortcut adds to a draft. The face waits for the picker and Enter. */
export function WindowShortcut() {
  const navigate = useNavigate()
  const router = useRouter()
  const { bot, section } = useParams({ strict: false })
  const [error, setError] = useState('')
  const floating = getBridge()?.floatingBot
  const enabled = useUi(state => state.floatingBot)
  const theme = useUi(state => state.theme)
  const mini = useUi(state => state.miniChat)
  const connected = useConnection(state => state.status === 'connected' && !!state.daemon)

  const setup = useRouterState({
    select: state => /^\/(connect|onboarding)/.test(state.location.pathname)
  })

  const owner = useBots(state =>
    floating && enabled && !setup && state.loaded
      ? Object.values(state.byName).find(item => item.primary)
      : undefined
  )

  const opening = useRef(false)
  const ownerName = owner?.name
  const primary = connected ? owner : undefined
  const primaryName = primary?.name
  const displayName = primary?.display_name || primaryName
  const { image, style } = botFace(primary)
  const mood = moodForStatus(primary?.status)

  useEffect(() => {
    void floating?.display(displayName ? { image, style, name: displayName, mood, theme } : null)
  }, [displayName, floating, image, mood, style, theme])

  // A drop hides the face but keeps the same owner. Remember the last
  // installation while the replacement socket waits for hexbot.info.
  useEffect(() => {
    if (!ownerName) {
      return
    }

    const clear = () => {
      if (useUi.getState().miniMessages.length) {
        useUi.setState({ miniMessages: [] })
      }
    }

    let { daemon } = useConnection.getState()

    const off = useConnection.subscribe((next, previous) => {
      // An older daemon may have neither an installation nor a replay epoch
      // to confirm that the same process is back at this address.
      const unidentified = !next.daemon && !next.epoch && !daemon?.install_id

      if (
        next.target !== previous.target ||
        next.epoch !== previous.epoch ||
        next.status === 'unauthorized' ||
        next.status === 'idle' ||
        unidentified ||
        (next.daemon && daemon && next.daemon.install_id !== daemon.install_id)
      ) {
        clear()
      }

      daemon = next.daemon ?? daemon
    })

    return () => {
      off()
      clear()
    }
  }, [ownerName])

  useEffect(() => {
    if (!floating) {
      return
    }

    const off = floating.onExpanded(useUi.getState().exitMiniChat)

    return () => {
      off()
      void floating.display(null)
    }
  }, [floating])

  useEffect(() => {
    if (!mini || !floating) {
      return
    }

    if (mini.section !== section || !primaryName || primaryName !== bot) {
      void floating.chat('expand')

      return
    }

    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"]')
      ) {
        void floating.chat('close')
      }
    }

    window.addEventListener('keydown', escape)

    return () => window.removeEventListener('keydown', escape)
  }, [bot, floating, mini, primaryName, section])

  useEffect(() => {
    const screen = getBridge()?.screen

    async function open(badge: boolean) {
      const connection = connectionRead()
      const location = router.history.location
      const { daemon, epoch, status, target } = useConnection.getState()
      const { lastSection } = useUi.getState()
      const { byName, order } = useBots.getState()
      const last = lastSection?.daemon === daemon?.install_id ? lastSection?.bot : undefined

      const name = badge
        ? primaryName
        : (bot ?? (last && byName[last] ? last : order.find(id => byName[id]?.primary)))

      if (status !== 'connected' || !name || !byName[name]) {
        if (!badge) {
          setError('Open a bot’s chat before taking a screenshot.')
          await screen?.showChat()
        }

        return
      }

      // The picker belongs to this connection. A saved question can be
      // retried on a new one once the same daemon and bot are available.
      const sameOwner = () => {
        const next = useConnection.getState()

        return (
          next.status === 'connected' &&
          next.target === target &&
          next.epoch === epoch &&
          next.daemon !== null &&
          next.daemon.install_id === daemon?.install_id &&
          useUi.getState().floatingBot &&
          useBots.getState().byName[name]?.primary === true
        )
      }

      const valid = () => connection() && (!badge || sameOwner())
      const current = () => valid() && router.history.location === location

      try {
        const message = badge ? await floating?.compose(theme) : null
        const shot = badge ? null : await screen?.captureWindow('active')

        if (!(badge ? message?.text.trim() : shot) || !current()) {
          return
        }

        setError('')

        // A legacy daemon may need the user to pick a conversation.
        if (!badge || !daemon?.one_chat) {
          await (badge ? floating?.showChat() : screen?.showChat())
        }

        if (!current()) {
          return
        }

        // Keep the open composer mounted, including its text and other files.
        // The badge always names the primary bot's own chat, even from a room.
        const active =
          section &&
          bot === name &&
          !sectionsActions().byId[section]?.peer_bot &&
          useUi.getState().peerRoute !== section &&
          (!badge || knownChat(name)?.id === section)

        const chat = active ? section : (await sectionsActions().chat(name, current))?.id

        if (!chat || !current()) {
          return
        }

        useUi.getState().closeThread()

        const switching = chat !== section || name !== bot
        const keepDraft = badge && switching ? currentDraft() : undefined

        if (switching) {
          await navigate({ params: { bot: name, section: chat }, to: '/b/$bot/s/$section' })
        }

        const destination = router.state.matches.at(-1)?.params

        if (!valid() || destination?.bot !== name || destination.section !== chat) {
          return
        }

        if (message && floating) {
          keepDraft?.()
          visualsActions().hide()
          useUi.getState().openMiniChat(chat)
          await floating.chat('open')

          const inChat = () => {
            const params = router.state.matches.at(-1)?.params

            return sameOwner() && params?.bot === name && params.section === chat
          }

          if (connection() && inChat()) {
            useUi.getState().addMiniMessage({
              ...message,
              id: nextMessageId('floating'),
              section: chat,
              status: 'queued',
              current: inChat
            })
          }
        } else if (shot) {
          fileCommentsActions().attach(chat, new Screenshot(shot))
        }
      } catch {
        if (valid()) {
          if (badge) {
            useUi.getState().exitMiniChat()
            setError('Could not open the screen picker or your primary bot’s chat. Try again.')
            await floating?.showChat()
          } else if (current()) {
            setError(
              'Could not attach the active window. Check Screen Recording access and try again.'
            )
            await screen?.showChat()
          }
        }
      }
    }

    const unsubscribe = screen?.onShortcut(() => open(false))

    const off = floating?.onOpen(async () => {
      if (!opening.current) {
        opening.current = true

        try {
          await open(true)
        } finally {
          opening.current = false
        }
      }
    })

    return () => {
      unsubscribe?.()
      off?.()
    }
  }, [bot, floating, navigate, primaryName, router, section, theme])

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
