import { Redirect, router, usePreventRemove } from 'expo-router'
import { type ReactNode, useEffect, useRef } from 'react'

import { useAppScreens } from '../App'
import { type BarAction, chatActions, ChatTitle } from '../src/screens'
import { splitNow } from '../src/shell/layout'
import { Pushed } from '../src/shell/PhoneStack'
import { IconButton, type IconName, useTheme } from '../src/ui'

// The chat's buttons in the app's own icons; the split view's bar on iPad
// takes SF Symbols instead.
const ICONS: Record<BarAction['systemImage'], IconName> = {
  desktopcomputer: 'desktop-outline',
  'desktopcomputer.and.arrow.down': 'desktop',
  'doc.on.doc': 'documents-outline',
  gearshape: 'settings-outline',
  magnifyingglass: 'search',
  'person.crop.circle': 'person-circle-outline'
}

/**
 * The open chat or room, under Hexbot's top bar: back, the chat's face and
 * name, and its buttons. Leaving the route closes the conversation; while a
 * file uploads, back waits.
 */
export default function Chat() {
  const app = useAppScreens()
  const theme = useTheme()
  const closed = useRef(app.onChatClosed)
  closed.current = app.onChatClosed
  usePreventRemove(app.uploading || app.hasThreadReturn, () => {
    if (!app.uploading && app.hasThreadReturn) app.onChatClosed()
  })
  // A window grown wide enough for the list beside the chat swaps this stack
  // for the split view, which shows the same chat: only leaving closes it.
  useEffect(() => () => (splitNow() ? undefined : closed.current()), [])
  // The chat closed from inside, as when its room is archived: back to the
  // list rather than a second list on top of it.
  const gone = !app.chat || !app.chatProps
  // The stack still draws this screen as it slides back to the list.
  const outgoing = useRef<ReactNode>(null)
  useEffect(() => {
    if (gone && router.canGoBack()) router.back()
  }, [gone])

  if (!app.chat || !app.chatProps) {
    return router.canGoBack() ? outgoing.current : <Redirect href="/" />
  }

  const props = app.chatProps

  outgoing.current = (
    <Pushed
      center={<ChatTitle {...props} />}
      testID="chat-bar"
      trailing={chatActions(props).map(action => (
        <IconButton
          accessibilityLabel={action.accessibilityLabel}
          color={action.live ? theme.info : undefined}
          icon={ICONS[action.systemImage]}
          key={action.key}
          onPress={action.onPress}
          testID={`chat-${action.key}`}
          variant="glass"
        />
      ))}
    >
      {app.chat}
    </Pushed>
  )
  return outgoing.current
}
