import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, parseJson, requireDaemon } from "@/lib/http";
import { getStore } from "@/lib/runtime";
import { daemonIdPattern, PUSH_TARGETS_MAX, PUSHES_PER_MINUTE, pushTokenPattern, sealedPattern, sendBotPush } from "@/lib/push";
// Only ids, tokens and what Connect cannot read: the words it can are its own (lib/push.ts).
const schema = z.object({
  targets: z.array(z.object({ token: z.string().regex(pushTokenPattern), device: z.string().regex(daemonIdPattern),
    sound: z.string().regex(/^hex_(message|done|ask|stopped)_([0-9]|1[0-9]|20)$/).optional(),
    notice: z.string().regex(/^(?:[a-f0-9]{32}|[a-f0-9]{64}|reply-[a-f0-9]{1,16}|room-[0-9]{1,19})$/).optional(),
    sealed: z.string().regex(sealedPattern).optional()
  }).strict()).min(1).max(PUSH_TARGETS_MAX),
  // A section or a room to open, never both. Without one, a silent push that only sets the number on the icon, so it needs one.
  section: z.string().regex(daemonIdPattern).optional(),
  room: z.string().regex(daemonIdPattern).optional(),
  badge: z.number().int().min(0).max(9999).optional(),
}).strict()
  .refine(body => body.section === undefined || body.room === undefined, { message: "A push opens a section or a room, not both" })
  .refine(body => body.section !== undefined || body.room !== undefined || body.badge !== undefined, { message: "A push without a section or room sets the icon's number" });
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const daemon = await requireDaemon(request); if (daemon instanceof NextResponse) return daemon;
  const body = await parseJson(request, schema); if (body instanceof NextResponse) return body;
  const { id } = await context.params; if (daemon.id !== id) return jsonError("forbidden", "The daemon token does not match this daemon", 403);
  const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
  if (!await getStore().claimRegistrationAttempt(`push:${daemon.id}`, minute, PUSHES_PER_MINUTE)) return jsonError("rate_limited", "Too many pushes; try again in a minute", 429);
  try { return NextResponse.json(await sendBotPush(body)); }
  catch { return jsonError("push_failed", "The push service did not accept the push", 502); }
}
