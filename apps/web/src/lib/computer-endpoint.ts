/**
 * This app's own computer as one of the user's computers (`machines.rs`).
 *
 * Only the desktop app connected to a daemon on another computer can offer
 * its computer, and only once the user allowed it there: the switch lives in
 * the Electron main process (apps/desktop/src/main/computer.ts), which asks
 * natively before it turns on and runs every request itself. The daemon can
 * neither turn it on nor reach past what it allows. This module only carries
 * the daemon's requests over the app's own connection and the answers back.
 */

import { useConnection } from '../stores/connection'

import { computersAttach, computersReply } from './api'
import { getBridge as bridge, type ComputerShare } from './bridge'
import { activeRpc } from './rpc'
import type { ComputerRequest } from './types'

/** Whether this app can offer its computer at all: the desktop app, on another computer than the daemon. */
export function canOfferComputer(): boolean {
  return Boolean(bridge()?.computer) && useConnection.getState().target?.kind === 'remote'
}

let offered: ComputerShare | null = null

let offering: Promise<void> = Promise.resolve()

/**
 * Tell the daemon what this computer allows now. Called on every connect
 * and every change. Offers go one at a time, and each reads the switch when
 * it runs, so a stop while an earlier offer was on its way always reaches
 * the daemon last.
 */
export function offerThisComputer(): Promise<void> {
  offering = offering.catch(() => {}).then(offerNow)

  return offering
}

async function offerNow(): Promise<void> {
  const computer = bridge()?.computer

  if (!computer || !canOfferComputer() || useConnection.getState().status !== 'connected') {
    return
  }

  const target = useConnection.getState().target
  const asked = activeRpc()
  const current = await computer.state()

  const folders =
    target?.kind === 'remote' ? await computer.folders?.(target.deviceToken) : undefined

  if (useConnection.getState().target !== target || activeRpc() !== asked) {
    return
  }

  // Nothing allowed and nothing offered on this connection: nothing to say.
  const sharing =
    current.terminal || current.desktop || Boolean(current.macApps?.length || folders?.length)

  if (!sharing && !offered) {
    return
  }

  try {
    await computersAttach({
      ...(folders ? { folders } : {}),
      desktop: current.desktop,
      mac_apps: current.macApps ?? [],
      ...(!current.terminal && current.macApps?.length ? { independent_mac_apps: true } : {}),
      name: current.name,
      os: current.os,
      screen_grants: true,
      terminal: current.terminal
    })
    offered = sharing ? current : null
  } catch {
    // An older daemon has no computers; this computer simply stays off there.
    offered = null
  }
}

/**
 * A connection that ends, by a drop, a revoked device or a switch to
 * another daemon, takes the offer with it and stops what bots started
 * here. The next connect offers this computer again.
 */
export function connectionClosed(): void {
  offered = null
  void bridge()?.computer?.release?.()
}

let watching = false

/** Re-offer whenever the user changes the switch here, from Settings or the tray. */
export function watchThisComputer(): void {
  const computer = bridge()?.computer

  if (watching || !computer?.onState) {
    return
  }

  watching = true
  computer.onState(() => void offerThisComputer())
}

/** Run one request from the daemon in the main process and send its answer back. */
export async function handleComputerRequest(payload: Record<string, unknown>): Promise<void> {
  const id = typeof payload.request_id === 'string' ? payload.request_id : null
  const computer = bridge()?.computer
  // Answers go back only on the connection that asked: after a switch to
  // another daemon, or a reconnect, they are dropped, never sent elsewhere.
  const asked = activeRpc()
  // A connection that got a new socket is a new connection to the daemon,
  // which failed this request when the old one went.
  const socket = asked?.socketId

  if (!id) {
    return
  }

  const answer = async (body: { error?: string; result?: unknown }): Promise<void> => {
    if (asked && activeRpc() === asked && asked.socketId === socket) {
      await computersReply(asked, id, body)
    }
  }

  // What bots started here ends: the user forgot this computer on the daemon
  // (offered again on the next connection or switch change), or this
  // connection replaced an older one (still offered, so a later stop or
  // switch change still reaches the daemon).
  if (payload.kind === 'release') {
    if (payload.reason !== 'replaced') {
      offered = null
    }

    try {
      await computer?.release?.()
      await answer({ result: { released: Boolean(computer?.release) } })
    } catch (error) {
      await answer({
        error: error instanceof Error ? error.message : String(error)
      }).catch(() => {})
    }

    return
  }

  // The user stopped the chat: that request's command ends. Nothing to answer.
  if (payload.kind === 'cancel') {
    if (typeof payload.cancels === 'string') {
      void computer?.cancel?.(payload.cancels)
    }

    return
  }

  if (!computer || !canOfferComputer()) {
    await answer({ error: 'This computer does not let bots use it.' }).catch(() => {})

    return
  }

  try {
    const target = useConnection.getState().target

    const request =
      payload.kind === 'folder'
        ? { ...payload, token: target?.kind === 'remote' ? target.deviceToken : undefined }
        : payload

    const result = await computer.run(request as unknown as ComputerRequest)
    await answer({ result })
  } catch (error) {
    await answer({
      error: error instanceof Error ? error.message : String(error)
    }).catch(() => {})
  }
}
