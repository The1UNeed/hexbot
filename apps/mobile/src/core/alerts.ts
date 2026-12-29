/**
 * This iPhone's own alerts (modules/hexbot-alerts): each bot's name, face,
 * words and stack, as a messaging app shows a person's.
 */
export interface Alerts {
  /** The key the daemon seals this phone's alerts for; the other half never leaves the phone. */
  publicKey(): Promise<string>
  /** Keeps `image`, in base64, as the face of `bot` on the daemon this phone is `device` of. */
  saveFace(device: string, bot: string, image: string): Promise<void>
  /** Drops that daemon's other faces. */
  keepFaces(device: string, bots: string[]): Promise<void>
  present(alert: {
    bot: string
    title: string
    body: string
    sound: string | null
    conversation: string
    device: string
    data: Record<string, unknown>
  }): Promise<void>
}

/** None on the web, on Android or in a build from before; see alerts.native.ts. */
export const alerts: Alerts | null = null
