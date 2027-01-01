/** This browser's push subscription, and the service worker's renewal (static/sw.js). */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api } from "./api";
import { disablePush, dropStrayPush, forgetPush, thisDeviceId } from "./push-client";

const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/1", unsubscribe: vi.fn(async () => true) };
const registration = { pushManager: { getSubscription: async () => sub }, unregister: vi.fn(async () => true) };
const api = (over: object) => ({ deletePushDevice: vi.fn(async () => {}), ...over }) as unknown as Api;

beforeEach(() => {
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => registration }, userAgent: "" });
  vi.stubGlobal("window", { PushManager: {}, Notification: {} });
  vi.stubGlobal("Notification", { permission: "granted" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("turning push off", () => {
  it("unsubscribes the browser even when the server refuses, and says so", async () => {
    const down = api({ deletePushDevice: async () => Promise.reject(new Error("500")) });
    await expect(disablePush(down)).rejects.toThrow("500");
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    await forgetPush(down); // sign-out goes on
    expect(sub.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it("removes the worker when the browser won't unsubscribe", async () => {
    sub.unsubscribe.mockRejectedValueOnce(new Error("no"));
    await disablePush(api({}));
    expect(registration.unregister).toHaveBeenCalledTimes(1);
  });

  it("drops a subscription the signed-in account doesn't have, and keeps its own", async () => {
    const id = await thisDeviceId();
    await dropStrayPush(api({ pushDevices: async () => ({ publicKey: "k", devices: [{ id, label: "", createdAt: "" }] }) }));
    expect(sub.unsubscribe).not.toHaveBeenCalled();
    await dropStrayPush(api({ pushDevices: async () => ({ publicKey: "k", devices: [] }) }));
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("the service worker's renewal", () => {
  const renew = async (status: number, old: string | null) => {
    const on: Record<string, (ev: unknown) => void> = {};
    const fresh = { endpoint: "https://fcm.googleapis.com/fcm/send/2", toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/2", keys: {} }), unsubscribe: vi.fn(async () => true) };
    const store = new Map<string, Response>(old ? [["/push-endpoint", new Response(old)]] : []);
    const caches = { open: async () => ({ match: async (k: string) => store.get(k), put: async (k: string, v: Response) => void store.set(k, v) }) };
    const send = vi.fn(async (_url: string, _init: { body: string }) => new Response(null, { status }));
    const self = { addEventListener: (n: string, f: (ev: unknown) => void) => (on[n] = f) };
    new Function("self", "caches", "fetch", readFileSync(new URL("../../static/sw.js", import.meta.url), "utf8"))(self, caches, send);
    let done: Promise<unknown> = Promise.resolve();
    on.pushsubscriptionchange!({ newSubscription: fresh, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
    return { fresh, send };
  };

  it("names the subscription it replaces", async () => {
    const { fresh, send } = await renew(204, sub.endpoint);
    expect(JSON.parse(send.mock.calls[0]![1].body)).toMatchObject({ endpoint: fresh.endpoint, replaces: sub.endpoint });
    expect(fresh.unsubscribe).not.toHaveBeenCalled();
  });

  it("stops here when the device was turned off, or what it replaces is unknown", async () => {
    expect((await renew(404, sub.endpoint)).fresh.unsubscribe).toHaveBeenCalledTimes(1);
    const unknown = await renew(204, null);
    expect(unknown.send).not.toHaveBeenCalled();
    expect(unknown.fresh.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
