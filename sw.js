// Чтобы сайт открывался без интернета: сначала сеть, если её нет — сохранённая копия
const NAME = 'sait-1';
const FILES = ['./', 'index.html', 'app.js', 'GTFS.zip', 'adreses.json', 'icon.png', 'manifest.json'];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(NAME).then(c => c.addAll(FILES))); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(NAME), old = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; });
    if (!old) return net;
    // плохая связь: ждём сеть 2,5 секунды и показываем копию
    return Promise.race([net.catch(() => old), new Promise(r => setTimeout(r, 2500, old))]);
  })());
});
