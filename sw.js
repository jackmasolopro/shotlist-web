// Offline cache. Same-origin files only; the app makes no other network requests.
const V = 'shotlist-v18';
const VB = 'shotlist-models-1'; // models and runtime are large and versioned by path: keep them across app releases
const SHELL = ['./', 'index.html', 'css/app.css', 'manifest.webmanifest', 'icons/icon.svg',
  'js/app.js', 'js/i18n.js', 'js/packs.js', 'js/posemath.js', 'js/ranker.js', 'js/metrics.js', 'js/store.js', 'js/pose.js', 'js/spot.js', 'js/ghost.js', 'poses/poses.json'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V && k !== VB).map((k) => caches.delete(k)))));
  self.clients.claim();
});
// App code: network first so updates show up; models and runtime (large, versioned): cache first.
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const big = u.pathname.includes('/vendor/');
  e.respondWith((async () => {
    const c = await caches.open(big ? VB : V);
    if (big) {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }
    try {
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch {
      return (await c.match(e.request)) || Response.error();
    }
  })());
});
