/** This browser's Web Push subscription (SPEC-CLOUD.md "Decision inbox"). Browser only. */
import { ApiError, type Api } from "#lib/api.ts";
import { deviceLabel } from "#lib/device-label.ts";

const WORKER = "/sw.js";

/**
 * `install`: iOS and iPadOS only offer push to a site added to the home screen.
 * `denied`: the user (or browser) blocked notifications for this site.
 */
export type PushSupport = "ok" | "install" | "denied" | "none";

export function pushSupport(): PushSupport {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return Notification.permission === "denied" ? "denied" : "ok";
  }
  const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return iOS ? "install" : "none";
}

async function subscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== "ok") return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** This browser's id in the device list (the SHA-256 of its endpoint), or null when it is not subscribed. */
export async function thisDeviceId(): Promise<string | null> {
  const sub = await subscription();
  if (!sub) return null;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub.endpoint));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const bin = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Ask permission, subscribe and register. False when the user said no. Call it from a click: browsers require one. */
export async function enablePush(api: Api, publicKey: string): Promise<boolean> {
  if ((await Notification.requestPermission()) !== "granted") return false;
  await navigator.serviceWorker.register(WORKER);
  const { pushManager } = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) };
  let sub: PushSubscription;
  try {
    sub = await pushManager.subscribe(options);
  } catch (err) {
    // An old subscription made with another key blocks a new one.
    const old = await pushManager.getSubscription();
    if (!old) throw err;
    await old.unsubscribe();
    sub = await pushManager.subscribe(options);
  }
  try {
    await api.savePushDevice(deviceOf(sub));
  } catch (err) {
    await sub.unsubscribe(); // never on here but unknown to the server
    throw err;
  }
  await remember(sub);
  return true;
}

function deviceOf(sub: PushSubscription) {
  const { endpoint, keys } = sub.toJSON();
  return {
    endpoint: endpoint ?? "",
    keys: { p256dh: keys?.["p256dh"] ?? "", auth: keys?.["auth"] ?? "" },
    label: deviceLabel(navigator.userAgent),
  };
}

/** The endpoint the server has for this browser. Some browsers don't tell the service worker which subscription a new one replaces. */
async function remember(sub: PushSubscription): Promise<void> {
  try {
    await (await caches.open("push")).put("/push-endpoint", new Response(sub.endpoint));
  } catch {
    /* no storage: a renewal then needs the browser to name the old one */
  }
}

async function remembered(): Promise<string | undefined> {
  try {
    return await (await (await caches.open("push")).match("/push-endpoint"))?.text();
  } catch {
    return undefined;
  }
}

/**
 * Turn this browser off, here and on the server. Neither waits for the other:
 * with the browser's side gone nothing can show here, whatever the server
 * answered, and the push service reports the device gone at the next send.
 */
export async function disablePush(api: Api): Promise<void> {
  const [sub, id] = await Promise.all([subscription(), thisDeviceId()]);
  if (!sub || !id) return;
  const [server] = await Promise.allSettled([api.deletePushDevice(id), stopHere(sub)]);
  if (server.status === "rejected") throw server.reason;
}

async function stopHere(sub: PushSubscription): Promise<void> {
  if (await sub.unsubscribe().catch(() => false)) return;
  // Removing the worker ends its subscription too.
  await (await navigator.serviceWorker.getRegistration("/"))?.unregister();
}

/** Sign-out's share: never fails, and never holds it for long. */
export async function forgetPush(api: Api): Promise<void> {
  await Promise.race([disablePush(api).catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
}

/**
 * Stop here when this browser's subscription isn't one of the signed-in
 * account's devices: it was turned off from elsewhere, or belongs to whoever
 * was signed in before. Unless its renewal (static/sw.js) never reached the
 * server: then finish that, and stop only if the server refuses it.
 */
export async function dropStrayPush(api: Api): Promise<void> {
  const [sub, id] = await Promise.all([subscription(), thisDeviceId()]);
  if (!sub || !id) return;
  const { devices } = await api.pushDevices();
  if (devices.some((d) => d.id === id)) return;
  const replaces = await remembered();
  if (!replaces || replaces === sub.endpoint) return stopHere(sub);
  try {
    await api.savePushDevice({ ...deviceOf(sub), replaces });
    await remember(sub);
  } catch (err) {
    if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) await stopHere(sub);
  }
}
