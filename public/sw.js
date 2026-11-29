const CACHE = 'calc-pro-v022-password-form';
const shell = ['/', '/style.css', '/app.js', '/calculator.js', '/i18n.js', '/photos.js', '/admin.js', '/manifest.json',
  '/calc-icon-180.png', '/calc-icon-192.png', '/calc-icon-512.png', '/calc-icon-maskable-512.png'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(shell.map(path => new Request(path, { cache:'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('calc-pro-') && key !== CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET' || !shell.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return await cache.match(url.pathname) || fetch(event.request);
  })());
});

self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('Calc Pro', {
    icon:'/calc-icon-192.png', tag:'calc-pro', renotify:false
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    const client = windows.find(window => new URL(window.url).origin === self.location.origin);
    if (client) {
      const calculator = await client.navigate('/');
      if (calculator) { await calculator.focus(); return; }
    }
    await self.clients.openWindow('/');
  })());
});
