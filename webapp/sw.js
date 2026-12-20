// Virelia service worker: Web Push only. It caches nothing, so the app is
// always served fresh by the server.
//
// A push carries {type, title, body, sessionId, tag}: a fixed headline and
// the chat's title, never the prompt or the answer (see notify.mjs).

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = String(data.title || 'Virelia').slice(0, 80);
  const options = {
    body: String(data.body || '').slice(0, 120),
    tag: String(data.tag || 'virelia'),
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { sessionId: String(data.sessionId || ''), type: String(data.type || '') },
    requireInteraction: data.type === 'approval',
  };
  event.waitUntil(
    (async () => {
      // The open, focused app already shows the result; browsers allow
      // skipping the notification while a page of the site is in front.
      if (data.type === 'done' || data.type === 'failed') {
        const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        if (wins.some((w) => w.focused && w.visibilityState === 'visible')) return;
      }
      await self.registration.showNotification(title, options);
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const sessionId = event.notification.data?.sessionId || '';
  const type = event.notification.data?.type || '';
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (win) {
        await win.focus();
        win.postMessage({ type: 'virelia-open', sessionId, kind: type });
        return;
      }
      await self.clients.openWindow(`/#open=${encodeURIComponent(sessionId)}${type ? `&kind=${encodeURIComponent(type)}` : ''}`);
    })(),
  );
});
