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
const CACHE = 'ichialgo-shell-v2';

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

/**
 * A push arrived.
 *
 * IT MUST ALWAYS SHOW SOMETHING. A subscription is created with
 * userVisibleOnly: true, which is a promise to the browser that every push
 * produces a visible notification. Break it and Chrome substitutes its own -
 * "This site has been updated in the background" - which looks like a bug and
 * cannot be styled away. So a push with no data, or data that will not parse,
 * still shows the generic line below rather than returning early.
 *
 * The payload is deliberately small and pre-formatted by the server (see
 * server/push.mjs formatPush): there is no logic here to go out of step with
 * what the scanner decided, and a service worker is the worst place to keep
 * business rules - an old one can stay installed on a device for a long time.
 */
/**
 * A path on this origin, or '/'.
 *
 * `startsWith('/')` alone is NOT enough, and that is not a theoretical point:
 * '//evil.test/x' starts with a slash and resolves to https://evil.test/x, so
 * openWindow() would carry somebody off the origin from a notification tap.
 * A protocol-relative URL is therefore rejected explicitly.
 *
 * The payload is written by our own server, so in practice this is always
 * '/pair/EURUSD'. It is validated anyway because a service worker can stay
 * installed on a device for a very long time, and the version running on it is
 * the last place that gets to decide where a tap goes.
 */
function safePath(value) {
  if (typeof value !== 'string') return '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  return value;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }

  const title = typeof data.title === 'string' && data.title ? data.title : 'Ichialgo';
  const body =
    typeof data.body === 'string' && data.body ? data.body : 'A new signal is available.';
  const url = safePath(data.url);

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      // Same tag replaces instead of stacking, so a re-sent event cannot
      // produce a second notification. Keyed per event by the server.
      tag: typeof data.tag === 'string' && data.tag ? data.tag : undefined,
      // A replacement must not buzz again: the first one already did.
      renotify: false,
      // A trade is worth a buzz. Entries have a shelf life of about one bar.
      silent: false,
      data: { url },
    }),
  );
});

/**
 * The notification was tapped.
 *
 * Focus a tab that is already on the right page rather than opening another:
 * somebody with the app open and a notification arriving should not end up
 * with two copies of it.
 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Re-checked rather than trusted: this notification may have been created
  // by an older version of this worker.
  const target = safePath(event.notification.data?.url);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const win of wins) {
        if (new URL(win.url).pathname === target && 'focus' in win) return win.focus();
      }
      // Nothing on that page. Prefer re-using any open window over a new one.
      const open = wins.find((w) => 'navigate' in w && 'focus' in w);
      if (open) return open.navigate(target).then((w) => (w ? w.focus() : undefined));
      return self.clients.openWindow(target);
    }),
  );
});

/**
 * The push service replaced the subscription on its own.
 *
 * Browsers rotate an endpoint or its keys without asking, and a page is not
 * necessarily open when it happens. Re-subscribing here with the same key and
 * telling the server is what stops a device going quiet permanently - the old
 * row stops working and is pruned, and without this nothing would ever write
 * the new one.
 */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const old = event.oldSubscription;
        const res = await fetch('/api/push', { cache: 'no-store' });
        const { enabled, key } = await res.json();
        if (!enabled || !key) return;

        const fresh =
          event.newSubscription ??
          (await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: key,
          }));

        await fetch('/api/push', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subscription: fresh.toJSON() }),
        });
        if (old?.endpoint && old.endpoint !== fresh.endpoint) {
          await fetch('/api/push', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint: old.endpoint }),
          });
        }
      } catch {
        /* nothing useful to do here: the next page load re-subscribes */
      }
    })(),
  );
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
