import { useNavigate } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { Button, buttonVariants } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { ConnectorIcon } from '../../components/ui/connector-icon'
import { Input } from '../../components/ui/input'
import type { Bot, WeChatLogin } from '../../lib/types'
import {
  WECHAT_OWNER_NOTE,
  wechatAbout,
  wechatConnectedNote,
  wechatDisconnectDetail,
  wechatState
} from '../../lib/wechat'
import { usePlugins } from '../../stores/plugins'
import { useWeChat } from '../../stores/wechat'

import { errorText, Group, Heading, Row } from './shared'

const title = (
  <span className="flex items-center gap-2.5">
    <ConnectorIcon icon="wechat" />
    WeChat
  </span>
)

/** The daemon's QR code, black on white in both themes so a phone reads it. */
function QrCode({ qr }: { qr: NonNullable<WeChatLogin['qr']> }) {
  return (
    <svg
      aria-label="WeChat QR code"
      className="size-44 shrink-0 rounded-[10px] bg-white"
      role="img"
      shapeRendering="crispEdges"
      viewBox={`-3 -3 ${qr.size + 6} ${qr.size + 6}`}
    >
      <path d={qr.path} fill="#000" />
    </svg>
  )
}

/** A bot in WeChat: scan a code to connect it, see how it is, disconnect it. */
export function WeChatTab({ bot }: { bot: Bot }) {
  const navigate = useNavigate()
  const state = useWeChat(store => store.byBot[bot.name])
  const loadError = useWeChat(store => store.errors[bot.name])
  const { cancel, connect, disconnect, refresh, verify } = useWeChat.getState()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)
  const name = bot.display_name

  useEffect(() => {
    void refresh(bot.name)
  }, [bot.name, refresh])

  const attempt = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)

    try {
      await action()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  // Settings, Plugins, with WeChat in view: where it is turned on and off.
  const openPlugins = () => {
    usePlugins.getState().seek({ kind: 'plugin', name: 'WeChat' })
    void navigate({ params: { tab: 'plugins' }, to: '/settings/$tab' })
  }

  const showCode = (label: string) => (
    <Button
      busy={busy}
      onClick={() => void attempt(() => connect(bot.name))}
      size="sm"
      variant="primary"
    >
      {label}
    </Button>
  )

  const cancelButton = (
    <Button onClick={() => void attempt(() => cancel(bot.name))} size="sm" variant="ghost">
      Cancel
    </Button>
  )

  const loginCard = (login: WeChatLogin) => {
    switch (login.state) {
      case 'scan':
        return (
          <Group footer={WECHAT_OWNER_NOTE}>
            <div className="flex flex-wrap items-center gap-6 p-4">
              {login.qr ? <QrCode qr={login.qr} /> : null}
              <div className="min-w-52 flex-1">
                <p className="text-[length:var(--text-body)]">Scan this with WeChat</p>
                <ol className="mt-2 list-decimal space-y-1 pl-4 text-[length:var(--text-secondary)] text-muted">
                  <li>Open WeChat on your phone.</li>
                  <li>Tap +, then Scan, and point it at the code.</li>
                  <li>Confirm on the phone.</li>
                </ol>
                <div className="mt-4 flex flex-wrap gap-2">
                  <a
                    className={buttonVariants({ size: 'sm' })}
                    href={login.url}
                    rel="noreferrer"
                    target="_blank"
                  >
                    Open in browser
                  </a>
                  {cancelButton}
                </div>
              </div>
            </div>
          </Group>
        )

      case 'code':
        return (
          <Group footer="WeChat shows the digits on the phone that scanned the code.">
            <form
              className="flex flex-wrap gap-2 p-4"
              onSubmit={event => {
                event.preventDefault()
                void attempt(async () => {
                  await verify(bot.name, code)
                  setCode('')
                })
              }}
            >
              <Input
                aria-label="Digits from WeChat"
                autoComplete="off"
                autoFocus
                className="flex-1"
                inputMode="numeric"
                invalid={Boolean(login.error)}
                onChange={event => setCode(event.target.value)}
                placeholder="Digits from WeChat"
                value={code}
              />
              <Button busy={busy} disabled={!code.trim()} type="submit" variant="primary">
                Continue
              </Button>
              {cancelButton}
            </form>
            {login.error ? (
              <p
                className="px-4 py-2.5 text-[length:var(--text-secondary)] text-danger"
                role="alert"
              >
                {login.error}
              </p>
            ) : null}
          </Group>
        )

      case 'scanned':
        return (
          <Group>
            <Row
              control={cancelButton}
              description="Confirm on your phone to finish."
              title="Scanned"
            />
          </Group>
        )

      default:
        return (
          <Group footer={WECHAT_OWNER_NOTE}>
            <Row
              control={showCode('Show a new code')}
              description={<span className="text-danger">{login.error}</span>}
              title={title}
            />
          </Group>
        )
    }
  }

  let content: React.ReactNode

  if (state && !state.enabled) {
    content = (
      <Group footer="Turn it on in Settings, Plugins, then come back here to connect it.">
        <Row
          control={
            <Button onClick={openPlugins} size="sm" variant="primary">
              Open Plugins
            </Button>
          }
          description={`WeChat is off for ${name}.`}
          title={title}
        />
      </Group>
    )
  } else if (state) {
    const { login, wechat } = state

    content = (
      <div className="flex flex-col gap-6">
        {wechat ? (
          <Group footer={wechatConnectedNote(name)}>
            <Row
              control={wechat.status === 'error' && !login ? showCode('Show QR code') : null}
              description={
                <span className={wechat.status === 'error' ? 'text-danger' : undefined}>
                  {wechatState(wechat)}
                </span>
              }
              title={title}
            />
          </Group>
        ) : null}
        {login ? loginCard(login) : null}
        {!wechat && !login ? (
          <Group footer={WECHAT_OWNER_NOTE}>
            <Row
              control={showCode('Show QR code')}
              description="Scan a QR code with your phone to connect."
              title={title}
            />
          </Group>
        ) : null}
        {error ? (
          <p className="px-1 text-[length:var(--text-secondary)] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {wechat ? (
            <Button
              busy={busy}
              onClick={() =>
                void confirm({
                  detail: wechatDisconnectDetail(name),
                  title: `Disconnect ${name} from WeChat?`
                }).then(yes => {
                  if (yes) {
                    void attempt(() => disconnect(bot.name))
                  }
                })
              }
              variant="ghost"
            >
              Disconnect
            </Button>
          ) : null}
          <Button onClick={openPlugins} variant="ghost">
            Turn off in Plugins
          </Button>
        </div>
      </div>
    )
  } else {
    content = (
      <p className="px-1 text-[length:var(--text-secondary)] text-muted" role="status">
        {loadError
          ? /unknown method/i.test(loadError)
            ? 'Update the daemon to connect bots to WeChat.'
            : loadError
          : 'Loading'}
      </p>
    )
  }

  return (
    <div>
      <Heading description={wechatAbout(name)}>WeChat</Heading>
      {content}
    </div>
  )
}
