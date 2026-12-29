/** Expo's push service; the daemon never talks to it, so it holds no push credentials. */
export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
/** Pushes one daemon may send per minute, counted with registration attempts under a `push:` key. */
export const PUSHES_PER_MINUTE = 10;
export const PUSH_TARGETS_MAX = 20;
export const pushTokenPattern = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{1,160}\]$/;
/** Daemon-side ids: a section, a room, or the phone's paired device. */
export const daemonIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

/** An alert only that phone can open: the daemon pads each to one size (push_seal.rs), 2112 characters. */
export const sealedPattern = /^[A-Za-z0-9+/]{64,2998}={0,2}$/;

export interface PushTarget { token: string; device: string; sound?: string; notice?: string; sealed?: string }
/** `tickets` pairs Expo's receipt ids with tokens, for the daemon to ask about later. */
export interface PushResult { gone: string[]; failed: number; tickets: { id: string; token: string }[] }
export const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
/** Receipt ids one request may ask about. */
export const RECEIPTS_MAX = 300;

/**
 * Wakes the owner's phones about a bot's heartbeat message, an unread reply or a bot waiting on them, or silently
 * sets the number on the app's icon. The words Connect can read are its own: a
 * daemon chooses only which section or room to open, which saved daemon (by the
 * phone's device id) to open it on, a bundled sound, an opaque notice id and the unread count on the app's icon. The bot's name and
 * message come `sealed` for that phone, whose app opens them before the alert shows; Connect has no key, and a phone
 * that cannot open them shows Connect's words. Returns the tokens Expo no
 * longer knows, for the daemon to forget, and how many others failed.
 */
export async function sendBotPush(input: { targets: PushTarget[]; section?: string; room?: string; badge?: number }, send: typeof fetch = fetch): Promise<PushResult> {
  // `badge` is the owner's unread count for the app's icon: a number, not words.
  // Without a section or room the push is silent: no words, no sound, only the number on the icon,
  // for when what is unread changed while the app was closed (read elsewhere, a room message).
  const opens = input.section !== undefined ? { section: input.section } : input.room !== undefined ? { room: input.room } : undefined;
  const messages = input.targets.map(target => opens === undefined
    ? { to: target.token, badge: input.badge ?? 0 }
    : {
        to: target.token, title: "Hexbot", body: "One of your bots has a message for you.",
        data: { ...opens, device: target.device, notice: target.notice, sealed: target.sealed },
        // Lets the iPhone app's extension replace the words with the sealed ones.
        ...(target.sealed !== undefined && { mutableContent: true }),
        // Android takes its sound from the channel. iOS takes the bundled filename.
        sound: target.sound?.endsWith("_0") ? null : target.sound ? target.sound + ".wav" : "default",
        channelId: target.sound ?? "checkins", priority: "high",
        ...(input.badge !== undefined && { badge: input.badge })
      });
  const response = await send(EXPO_PUSH_URL, { method: "POST", headers: expoHeaders(), body: JSON.stringify(messages), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Expo push failed with ${response.status}`);
  const reply = await response.json() as { data?: { status?: string; id?: string; details?: { error?: string } }[] };
  const tickets = reply.data ?? [];
  const gone = tickets.flatMap((ticket, index) => ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered" ? [input.targets[index].token] : []);
  // A ticket missing from the reply counts as failed too.
  const failed = input.targets.length - tickets.filter(ticket => ticket.status === "ok").length - gone.length;
  if (failed > 0) console.warn(`Expo rejected ${failed} bot push(es): ${[...new Set(tickets.map(t => t.details?.error).filter(Boolean))].join(", ") || "no ticket"}`);
  return { gone, failed, tickets: receiptIds(tickets, input.targets) };
}

const receiptIds = (data: { status?: string; id?: string }[], targets: PushTarget[]) =>
  data.flatMap((ticket, index) => ticket.status === "ok" && typeof ticket.id === "string" && targets[index] ? [{ id: ticket.id, token: targets[index].token }] : []);

function expoHeaders(): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
  if (process.env.EXPO_ACCESS_TOKEN) headers.authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  return headers;
}

/**
 * Expo learns an app was removed only after APNs or FCM answer, so a token can
 * pass its ticket and fail its receipt. Returns the receipt ids that say the
 * device is gone; the daemon knows which token each belongs to.
 */
export async function botPushReceipts(ids: string[], send: typeof fetch = fetch): Promise<string[]> {
  const response = await send(EXPO_RECEIPTS_URL, { method: "POST", headers: expoHeaders(), body: JSON.stringify({ ids }), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Expo receipts failed with ${response.status}`);
  const reply = await response.json() as { data?: Record<string, { status?: string; details?: { error?: string } }> };
  return Object.entries(reply.data ?? {}).flatMap(([id, receipt]) => receipt.status === "error" && receipt.details?.error === "DeviceNotRegistered" ? [id] : []);
}
