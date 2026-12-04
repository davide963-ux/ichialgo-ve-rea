/**
 * The service worker. Its job is the app SHELL and nothing else.
 *
 * WHAT IT MUST NEVER DO
 * ─────────────────────
 * Cache /api. Every response under it is a signal, a quote or a scan
 * heartbeat — things whose whole value is being current. A cached one does
 * not look broken, it looks like yesterday's market, and a trading page
 * confidently showing a stale entry price is worse than a page that fails
 * to load. So /api is not merely network-first here, it is never touched:
 * the request falls straight through to the network as if no worker
 * existed.
 *
 * The other way this goes wrong is pinning people to an old build. A
 * cache-first HTML document does exactly that, for as long as the cache
 * lives, and no amount of deploying fixes it. Navigations are therefore
 * network-first and only fall back to the cached shell when the network is
 * genuinely unavailable.
 *
 * Hashed build assets are the one thing cached eagerly, and they are safe
 * to: /assets/index-a1b2c3.js is immutable by construction, because a new
 * build produces a new name.
 */
const CACHE = 'ichialgo-shell-v1';

self.addEventListener('install', (event) => {
  // The shell, so a cold start offline has something to show. Nothing else
  // is precached: the hashed asset names are not known here, and they are
  // picked up at runtime instead.
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(['/', '/manifest.webmanifest']))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  // Lets the page ask a waiting worker to take over immediately.
  if (event.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Another origin's problem: fonts, Telegram, anything cross-origin.
  if (url.origin !== self.location.origin) return;

  /**
   * THE RULE THIS FILE EXISTS TO ENFORCE.
   *
   * Not handled at all, so the browser does what it would have done
   * without a service worker installed.
   */
  if (url.pathname.startsWith('/api/')) return;

  // A page: fresh if at all possible, cached shell only when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => undefined);
          return res;
        })
        .catch(() => caches.match('/').then((hit) => hit ?? Response.error())),
    );
    return;
  }

  // Hashed build output and static images: immutable, so cache-first.
  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ??
        fetch(request).then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => undefined);
          }
          return res;
        }),
    ),
  );
});
