// Receives reminders for the Agenda file. Separate from the 168 Hours service worker.
const CACHE = 'agenda-alerts-v2'; // change this name to give all devices a new version
const ASSETS = ['./', './index.html', './manifest.json', './icon.png', './badge.png'];

self.addEventListener('install', e => {
  // A failed cache must not block the worker, because Web Push needs an active worker.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('agenda-alerts-v') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
// Use the network first. If the device is offline, use the stored page.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(fetch(e.request).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || (e.request.mode === 'navigate' ? caches.match('./index.html') : Response.error())));
});

// IndexedDB, not Cache Storage: a 168 Hours update deletes all caches of this site.
const idb = f => new Promise((ok, no) => {
  const o = indexedDB.open('agenda-alerts', 1);
  o.onupgradeneeded = () => o.result.createObjectStore('kv');
  o.onerror = () => no(o.error);
  o.onsuccess = () => { const q = f(o.result.transaction('kv', 'readwrite').objectStore('kv')); q.onsuccess = () => { ok(q.result); o.result.close(); }; q.onerror = () => { no(q.error); o.result.close(); }; };
});
const store = (name, v) => idb(s => s.put(v, name));
const load = async name => {
  const v = await idb(s => s.get(name));
  if (v || name !== 'link') return v;
  const old = await caches.match('link', { cacheName: 'agenda-alerts' }); // from the first version
  return old ? old.json() : null;
};
async function post(body) {
  const l = await load('link');
  if (!l) return;
  await fetch(l.api, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: l.key, ...body }) });
}
const answer = async (id, state) => { try { await post({ action: 'ack', id, state, endpoint: (await self.registration.pushManager.getSubscription())?.endpoint }); } catch (_) {} };
const pages = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(l => l.filter(c => c.url.startsWith(self.registration.scope)));

// The server cannot read the reminder. This device decrypts it with the key from the link.
const from64 = s => Uint8Array.from(atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function unseal(data) {
  const { secret } = await load('link');
  const k = await crypto.subtle.importKey('raw', Uint8Array.from(secret.match(/../g), x => parseInt(x, 16)), 'AES-GCM', false, ['decrypt']);
  const [iv, text] = data.split('.').map(from64);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, text)));
}

self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let id = 'agenda', d = { title: 'Agenda', body: 'You have a reminder. Open your agenda to see it.' };
    try { const m = e.data.json(); id = m.tag || id; d = await unseal(m.data); } catch (_) {}
    await self.registration.showNotification(d.title, {
      body: d.body, icon: 'icon.png', badge: 'badge.png',
      tag: id, renotify: true,      // a repeat alerts again, but does not make a second notification
      silent: false, vibrate: [200, 100, 200, 100, 400],
      requireInteraction: true,     // stay on the screen; Windows does this only if there are buttons
      actions: id === 'test' ? [{ action: 'done', title: 'OK' }] : [{ action: 'done', title: 'Done' }, { action: 'snooze', title: 'In 10 minutes' }],
      data: { id }
    });
    await answer(id, 'received'); // tell the server that this device works
    try {
      if (id !== 'test') await store('recent', [{ id, ...d, at: Date.now() }, ...(await load('recent') || []).filter(r => r.id !== id)].slice(0, 10));
      for (const c of await pages()) c.postMessage({ type: 'reminder' });
      await self.navigator.setAppBadge?.();
    } catch (_) {}
  })());
});

const finish = async (n, state) => { self.navigator.clearAppBadge?.().catch(() => {}); await answer(n.data?.id || n.tag, state); };
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    // A web page cannot open the local Agenda file. Open the page that shows the recent reminders.
    if (!e.action) try { const [p] = await pages(); await (p ? p.focus() : self.clients.openWindow(self.registration.scope)); } catch (_) {}
    await finish(e.notification, e.action === 'snooze' ? 'snooze' : 'done');
  })());
});
// The person closed the notification: that is an answer too.
self.addEventListener('notificationclose', e => e.waitUntil(finish(e.notification, 'done')));

// The browser can replace a subscription at any time. Send the new one to the server.
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    const l = await load('link');
    if (!l) return;
    const sub = e.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: l.vapid });
    await post({ action: 'subscribe', here: l.here, subscription: sub.toJSON(), old: e.oldSubscription?.endpoint || l.endpoint });
    await store('link', { ...l, endpoint: sub.endpoint });
  })());
});
