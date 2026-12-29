import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@/lib/store";
import { FakeTunnelProvider } from "@/lib/tunnels";
import { setRuntimeForTests } from "@/lib/runtime";
import { hashToken } from "@/lib/tokens";
import { botPushReceipts, EXPO_PUSH_URL, EXPO_RECEIPTS_URL, PUSHES_PER_MINUTE, sendBotPush } from "@/lib/push";
import { POST as receipts } from "@/app/api/daemons/[id]/push/receipts/route";
import { POST as push } from "@/app/api/daemons/[id]/push/route";

let store: MemoryStore;
const TOKEN = "hxd_daemon_token";
const phone = "ExponentPushToken[phone-1]";
beforeEach(async () => {
  store = new MemoryStore();
  setRuntimeForTests({ store, tunnels: new FakeTunnelProvider() });
  const user = await store.getOrCreateUser("clerk-user");
  await store.createDaemon({ userId: user.id, name: "Mac", slug: "mac", tunnelId: "t", tunnelHostname: "mac.example", ingressPort: 9119, tokenHash: hashToken(TOKEN) });
});
const call = (id: string, body: unknown, token = TOKEN) => push(new Request(`http://connect.test/api/daemons/${id}/push`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

describe("bot push", () => {
  it("sends Expo Connect's own words, the section and the device, never the message", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ data: [{ status: "ok", id: "r1" }, { status: "error", details: { error: "DeviceNotRegistered" } }, { status: "error", details: { error: "InvalidCredentials" } }] })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await sendBotPush({ targets: [{ token: phone, device: "d1" }, { token: "ExpoPushToken[old]", device: "d2" }, { token: "ExpoPushToken[bad]", device: "d3" }], section: "s1" }, send as typeof fetch);
    warn.mockRestore();
    expect(result).toEqual({ gone: ["ExpoPushToken[old]"], failed: 1, tickets: [{ id: "r1", token: phone }] });
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(EXPO_PUSH_URL);
    expect(JSON.parse(String(init.body))[0]).toEqual(expect.objectContaining({ to: phone, title: "Hexbot", body: "One of your bots has a message for you.", data: { section: "s1", device: "d1" } }));
    expect(JSON.parse(String(init.body))[0]).not.toHaveProperty("badge");
  });

  it("accepts only bundled sounds and preserves per-phone silence", async () => {
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ status: "ok" }, { status: "ok" }] })));
    const id = store.daemons[0].id;
    const target = { token: phone, device: "d1", notice: "room-42" };
    const targets = [{ ...target, sound: "hex_ask_20" }, { ...target, device: "d2", sound: "hex_ask_0" }];
    expect((await call(id, { targets, room: "garden" })).status).toBe(200);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toMatchObject([
      { channelId: "hex_ask_20", sound: "hex_ask_20.wav", data: { notice: "room-42" } },
      { channelId: "hex_ask_0", sound: null }
    ]);
    for (const sound of ["hex_ask_21", "hex_ask_01", "hex_ask_1.wav", "custom", "../other"]) {
      expect((await call(id, { targets: [{ ...target, sound }], room: "garden" })).status).toBe(400);
    }
    expect(send).toHaveBeenCalledOnce();
    send.mockRestore();
  });

  it("relays a sealed alert it cannot read, only to the phone it is for", async () => {
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ status: "ok" }, { status: "ok" }] })));
    const id = store.daemons[0].id;
    const sealed = `${"Ab+/".repeat(528)}`;
    const targets = [{ token: phone, device: "d1", sealed }, { token: "ExpoPushToken[old]", device: "d2" }];
    expect((await call(id, { targets, section: "s1" })).status).toBe(200);
    const [first, second] = JSON.parse(String(send.mock.calls[0][1]?.body));
    // Connect's words stay, for a phone that cannot open it.
    expect(first).toMatchObject({ title: "Hexbot", body: "One of your bots has a message for you.", mutableContent: true, data: { section: "s1", device: "d1", sealed } });
    expect(second).not.toHaveProperty("mutableContent");
    expect(second.data).toEqual({ section: "s1", device: "d2" });
    // Apple refuses a push over 4096 bytes.
    expect(JSON.stringify(first).length).toBeLessThan(4096);
    for (const bad of ["The draft is ready.", "", "A".repeat(3004), 5]) {
      expect((await call(id, { targets: [{ token: phone, device: "d1", sealed: bad }], section: "s1" })).status).toBe(400);
    }
    expect(send).toHaveBeenCalledOnce();
    send.mockRestore();
  });

  it("opens a room the same way, with the same words, and never a section and a room at once", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ data: [{ status: "ok", id: "r1" }] })));
    await sendBotPush({ targets: [{ token: phone, device: "d1" }], room: "garden", badge: 2 }, send as typeof fetch);
    const [, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))[0]).toEqual(expect.objectContaining({ title: "Hexbot", body: "One of your bots has a message for you.", data: { room: "garden", device: "d1" }, badge: 2 }));
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ status: "ok" }] })));
    const id = store.daemons[0].id;
    const targets = [{ token: phone, device: "d1" }];
    expect((await call(id, { targets, room: "garden" })).status).toBe(200);
    expect((await call(id, { targets, room: "garden", section: "s1" })).status).toBe(400);
    expect((await call(id, { targets, room: "../garden" })).status).toBe(400);
    fetchMock.mockRestore();
  });

  it("puts the daemon's unread count on the icon, and nothing but a count", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ data: [{ status: "ok", id: "r1" }] })));
    await sendBotPush({ targets: [{ token: phone, device: "d1" }], section: "s1", badge: 3 }, send as typeof fetch);
    const [, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))[0]).toEqual(expect.objectContaining({ badge: 3, body: "One of your bots has a message for you." }));
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ status: "ok" }] })));
    const id = store.daemons[0].id;
    const ok = { targets: [{ token: phone, device: "d1" }], section: "s1" };
    expect((await call(id, { ...ok, badge: 0 })).status).toBe(200);
    for (const badge of [-1, 1.5, "3", 10_000]) expect((await call(id, { ...ok, badge })).status).toBe(400);
    fetchMock.mockRestore();
  });

  it("sets only the number on the icon when no section is named: no words, no sound, no data", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ data: [{ status: "ok", id: "r1" }] })));
    await sendBotPush({ targets: [{ token: phone, device: "d1" }], badge: 5 }, send as typeof fetch);
    const [, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual([{ to: phone, badge: 5 }]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ status: "ok" }] })));
    const id = store.daemons[0].id;
    expect((await call(id, { targets: [{ token: phone, device: "d1" }], badge: 0 })).status).toBe(200);
    // Neither a section nor a number: nothing to push.
    expect((await call(id, { targets: [{ token: phone, device: "d1" }] })).status).toBe(400);
    fetchMock.mockRestore();
  });

  it("refuses another daemon's id, an unknown token, and anything but Expo tokens", async () => {
    const id = store.daemons[0].id;
    const ok = { targets: [{ token: phone, device: "d1" }], section: "s1" };
    expect((await call("someone-else", ok)).status).toBe(403);
    expect((await call(id, ok, "hxd_unknown")).status).toBe(401);
    for (const body of [
      { targets: [{ token: "https://evil.example/hook", device: "d1" }], section: "s1" },
      { targets: [{ token: phone, device: "d1" }], section: "../s1" },
      { targets: [{ token: phone, device: "d1", title: "Pay now" }], section: "s1" },
      { ...ok, bot: "Your bank" },
      { ...ok, message: "chat text" },
    ]) expect((await call(id, body)).status).toBe(400);
  });

  it("limits each daemon to a few pushes a minute", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ status: "ok" }] })));
    const id = store.daemons[0].id;
    const ok = { targets: [{ token: phone, device: "d1" }], section: "s1" };
    for (let i = 0; i < PUSHES_PER_MINUTE; i++) expect((await call(id, ok)).status).toBe(200);
    const limited = await call(id, ok);
    fetchMock.mockRestore();
    expect(limited.status).toBe(429);
  });

  it("reads Expo's receipts for devices that went away after their ticket", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ data: { r1: { status: "ok" }, r2: { status: "error", details: { error: "DeviceNotRegistered" } }, r3: { status: "error", details: { error: "MessageRateExceeded" } } } })));
    expect(await botPushReceipts(["r1", "r2", "r3"], send as typeof fetch)).toEqual(["r2"]);
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(EXPO_RECEIPTS_URL);
    expect(JSON.parse(String(init.body))).toEqual({ ids: ["r1", "r2", "r3"] });
    const id = store.daemons[0].id;
    const ask = (body: unknown, token = TOKEN, target = id) => receipts(new Request(`http://connect.test/api/daemons/${target}/push/receipts`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: target }) });
    expect((await ask({ ids: ["r1"] }, "hxd_unknown")).status).toBe(401);
    expect((await ask({ ids: ["r1"] }, TOKEN, "someone-else")).status).toBe(403);
    expect((await ask({ ids: ["../x"] })).status).toBe(400);
  });
});
