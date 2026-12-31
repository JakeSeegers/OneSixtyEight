// Receives reminders for the Agenda file. Separate from the 168 Hours service worker.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch (_) {}
  e.waitUntil(self.registration.showNotification(d.title || 'Agenda', {
    body: d.body || 'You have a reminder.', tag: d.tag || 'agenda', renotify: true, requireInteraction: true
  }));
});

// A web page cannot open a local file. A click closes the notification only.
self.addEventListener('notificationclick', e => e.notification.close());

// The browser can replace a subscription at any time. Send the new one to the server.
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    const r = await (await caches.open('agenda-alerts')).match('link');
    if (!r) return;
    const { key, here, api, vapid } = await r.json();
    const sub = e.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapid });
    await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'subscribe', key, here, subscription: sub.toJSON(), old: e.oldSubscription?.endpoint }) });
  })());
});
