// The Brainz service worker: decision notifications only (SPEC-CLOUD.md
// "Decision inbox"). It has no fetch handler, so it never caches or serves a
// page (its cache holds this browser's push endpoint only). Registered when someone turns notifications on (src/lib/push-client.ts).

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const openWindows = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {
    // Show the plain notification: browsers require one for every push.
  }
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(message.title ?? "Decision needed", {
        body: message.body ?? "An agent is waiting for an answer.",
        tag: message.tag,
        icon: "/icons/icon-192.png",
        badge: "/icons/badge-96.png",
        data: { url: message.url ?? "/decisions" },
      });
      for (const client of await openWindows()) client.postMessage("decisions-changed");
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? "/decisions", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const open = (await openWindows()).find((c) => new URL(c.url).pathname === "/decisions");
      if (!open) return self.clients.openWindow(url.href);
      await open.focus();
      open.postMessage({ open: url.searchParams.get("d") });
    })(),
  );
});

// The browser replaced the subscription: carry the device on, if it is still on.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const remembered = await caches.open("push");
      const replaces = event.oldSubscription?.endpoint ?? (await (await remembered.match("/push-endpoint"))?.text());
      const options = event.oldSubscription?.options;
      const sub = event.newSubscription ?? (options && (await self.registration.pushManager.subscribe(options)));
      if (!sub) return;
      const { endpoint, keys } = sub.toJSON();
      if (!replaces) return void (await sub.unsubscribe());
      const res = await fetch("/api/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint, keys, label: "Renewed device", replaces }),
      }).catch(() => null);
      // No answer, or a server error: the next signed-in page tries again (dropStrayPush), from the endpoint remembered here.
      if (!res || res.status === 429 || res.status >= 500) return void (await remembered.put("/push-endpoint", new Response(replaces)));
      // Turned off from elsewhere, or signed out: never on here alone.
      if (!res.ok) return void (await sub.unsubscribe());
      await remembered.put("/push-endpoint", new Response(endpoint));
    })(),
  );
});
