// Riyaz service worker: saves the app and every sound on first load, so it
// opens and plays with no connection. Bump VERSION and the ?v= numbers
// together whenever any file changes (tests/run.mjs checks they match), so a
// phone always swaps the whole set at once.

const VERSION = 'riyaz-v9';

const SHELL = [
  './',
  'index.html',
  'riyaz.css?v=9',
  'js/app.js?v=9',
  'js/engine.js?v=9',
  'js/theka.js?v=9',
  'js/store.js?v=9',
  'js/tuner.js?v=9',
  'data/taals.json?v=9',
  'data/bols.json?v=9',
  'data/raags.json?v=9',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'samples/CREDITS.txt',
  '../home2.css?v=20261215a',
  '../logo.png',
];

const SAMPLES = [
  'tabla/dha_1.mp3',
  'tabla/dha_2.mp3',
  'tabla/dha_3.mp3',
  'tabla/dhin_1.mp3',
  'tabla/dhin_2.mp3',
  'tabla/na_1.mp3',
  'tabla/na_2.mp3',
  'tabla/tin_1.mp3',
  'tabla/tun_1.mp3',
  'tabla/tun_2.mp3',
  'tabla/tun_3.mp3',
  'tabla/ti_1.mp3',
  'tabla/te_1.mp3',
  'tabla/te_2.mp3',
  'tabla/re_1.mp3',
  'tabla/ke_1.mp3',
  'tabla/ke_2.mp3',
  'tabla/ke_3.mp3',
  'tabla/ke_4.mp3',
  'tabla/ge_1.mp3',
  'tabla/ge_2.mp3',
  'tabla/ge_3.mp3',
  'tabla/geopen_1.mp3',
  'tabla/geopen_2.mp3',
  'tabla/gebend_1.mp3',
  'tabla/na_3.mp3',
  'tabla/na_4.mp3',
  'tabla/na_5.mp3',
  'tabla/na_6.mp3',
  'tabla/tin_2.mp3',
  'tabla/tin_3.mp3',
  'tabla/tin_4.mp3',
  'tabla/tun_4.mp3',
  'tabla/te_3.mp3',
  'tabla/te_4.mp3',
  'tabla/ge_4.mp3',
  'tabla/ge_5.mp3',
  'tabla/ge_6.mp3',
  'tabla/dhin_3.mp3',
  'tabla/dhin_4.mp3',
  'tanpura/drone_sa.mp3', 'tanpura/drone_pa.mp3',
  'tanpura/real_pa_46.mp3', 'tanpura/real_pa_50.mp3', 'tanpura/real_pa_54.mp3', 'tanpura/real_pa_58.mp3',
].map(f => 'samples/' + f);

const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // cache: 'reload' skips the browser's own HTTP cache, so every file saved
    // here is the one on the server now, never an older copy.
    await cache.addAll([...SHELL, ...SAMPLES].map(u => new Request(u, { cache: 'reload' })));
    // Fonts are a nice-to-have offline; do not fail the install over them.
    try {
      const css = await fetch('https://fonts.googleapis.com/css2?family=Esteban&family=Poppins:ital,wght@0,300;0,400;0,500;0,600;0,700;1,300;1,400&display=swap');
      if (css.ok) await cache.put('https://fonts.googleapis.com/css2?family=Esteban&family=Poppins:ital,wght@0,300;0,400;0,500;0,600;0,700;1,300;1,400&display=swap', css);
    } catch (e) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('riyaz-') && key !== VERSION) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // The page itself: try the network for a fresh copy, fall back to the saved one.
  if (req.mode === 'navigate') {
    // Only the app page itself is saved as the page. Any other page opened
    // here (like the credits file) is served from its own saved copy.
    if (!/\/riyaz\/(index\.html)?$/.test(url.pathname)) {
      event.respondWith((async () => {
        const c = await caches.open(VERSION);
        return (await c.match(req)) || fetch(req);
      })());
      return;
    }
    event.respondWith((async () => {
      try {
        // no-cache: ask the server every time, so the page is never an old copy.
        const res = await fetchWithTimeout(new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' }), 3500);
        if (res.ok) { const c = await caches.open(VERSION); c.put('index.html', res.clone()); }
        return res;
      } catch (e) {
        const c = await caches.open(VERSION);
        return (await c.match('index.html')) || (await c.match('./')) || Response.error();
      }
    })());
    return;
  }

  // Google Fonts: serve the saved copy, refresh it in the background.
  if (FONT_HOSTS.includes(url.hostname)) {
    event.respondWith((async () => {
      const c = await caches.open(VERSION);
      const hit = await c.match(req);
      const net = fetch(req).then(res => { if (res.ok || res.type === 'opaque') c.put(req, res.clone()); return res; }).catch(() => null);
      return hit || (await net) || Response.error();
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Everything else from the site: saved copy first, then the network.
  event.respondWith((async () => {
    const c = await caches.open(VERSION);
    // Exact match only: a file with another ?v= number is another version.
    const hit = await c.match(req);
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok && url.pathname.includes('/riyaz/')) c.put(req, res.clone());
      return res;
    } catch (e) {
      return Response.error();
    }
  })());
});

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req).then(r => { clearTimeout(t); resolve(r); }, e => { clearTimeout(t); reject(e); });
  });
}
