// Service worker for kiosk tablets (MVP item 12). It keeps the kiosk and sign page files on the
// tablet, so they still open when the connection drops. It never stores anything from /api/: no
// document, no customer detail and no link. Registered only by the kiosk screen (public/kiosk.js).
'use strict';
const CACHE = 'orw-kiosk-v1';
const FILES = ['/kiosk.html', '/sign.html', '/app.css', '/kiosk.css', '/sign.css', '/kiosk.js', '/sign.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Pages: the network first, the kept copy when offline.
  if (req.mode === 'navigate') {
    const page = url.pathname === '/kiosk' ? '/kiosk.html' : url.pathname.startsWith('/s/') ? '/sign.html' : null;
    if (!page) return;
    event.respondWith(fetch(req).catch(() => caches.match(page)));
    return;
  }
  // Kiosk files: the network first so updates arrive, the kept copy when offline.
  if (FILES.includes(url.pathname)) {
    event.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(url.pathname, copy)); }
      return res;
    }).catch(() => caches.match(url.pathname)));
  }
});
