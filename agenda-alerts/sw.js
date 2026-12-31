// Receives reminders for the Agenda file. Separate from the 168 Hours service worker.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

// The server cannot read the reminder. This device decrypts it with the key from the link.
const from64 = s => Uint8Array.from(atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function unseal(data) {
  const r = await (await caches.open('agenda-alerts')).match('link'), { secret } = await r.json();
  const k = await crypto.subtle.importKey('raw', Uint8Array.from(secret.match(/../g), x => parseInt(x, 16)), 'AES-GCM', false, ['decrypt']);
  const [iv, text] = data.split('.').map(from64);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, text)));
}

self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let tag = 'agenda', d = { title: 'Agenda', body: 'You have a reminder. Open your agenda to see it.' };
    try { const m = e.data.json(); tag = m.tag || tag; d = await unseal(m.data); } catch (_) {}
    await self.registration.showNotification(d.title, { body: d.body, tag, renotify: true, requireInteraction: true });
  })());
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
