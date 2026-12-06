/**
 * The service worker's push handlers, run as real code.
 *
 * WHY NOT IN A BROWSER
 * ────────────────────
 * Because it cannot be. `showNotification` needs a notification platform, and
 * every headless Chromium - and this one headed under Xvfb too - hard-denies
 * the permission regardless of what CDP grants, so the handler can be
 * delivered a push and then fails at the only line that matters. A browser
 * test here would either be skipped or, worse, pass without asserting
 * anything.
 *
 * So public/sw.js is executed against a mock scope instead. That is not a
 * rewrite of the worker - it is the file on disk, evaluated, with the globals
 * a worker is given. What it proves is the part that is actually mine: that a
 * payload becomes the right notification, that a malformed one still produces
 * one, and that a tap lands on the right page.
 *
 * What it cannot prove is the browser's own half - that a real push wakes the
 * worker at all. That is covered by the wire format being correct
 * (server/push.test.mjs) and by the payload being what Chrome expects.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const SOURCE = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

/**
 * Load the worker and hand back its listeners.
 *
 * `new Function` over the real file, with the worker globals as parameters:
 * the alternative is copying the handler into the test, which would then pass
 * for ever while the shipped worker rotted.
 */
function loadWorker() {
  const listeners = new Map();
  const shown = [];
  const notifications = [];

  const self = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    location: { origin: 'https://ichialgo.world' },
    skipWaiting: vi.fn(),
    registration: {
      showNotification: vi.fn(async (title, opts) => {
        shown.push({ title, ...opts });
      }),
      pushManager: { subscribe: vi.fn() },
    },
    clients: {
      claim: vi.fn(),
      matchAll: vi.fn(async () => notifications),
      openWindow: vi.fn(async () => ({ focused: true })),
    },
  };

  const caches = {
    open: async () => ({ addAll: async () => undefined, put: async () => undefined }),
    keys: async () => [],
    match: async () => undefined,
    delete: async () => true,
  };

  // eslint-disable-next-line no-new-func -- the point is to run the real file
  new Function('self', 'caches', 'fetch', 'Response', 'URL', SOURCE)(
    self,
    caches,
    vi.fn(async () => ({ ok: true, json: async () => ({ enabled: false, key: null }) })),
    { error: () => ({}) },
    URL,
  );

  return { listeners, shown, self, windows: notifications };
}

/** Fire the push listener with a payload and wait for what it kicked off. */
async function push(w, raw) {
  const waits = [];
  await w.listeners.get('push')({
    data: raw === undefined ? null : { json: () => JSON.parse(raw) },
    waitUntil: (p) => waits.push(p),
  });
  await Promise.all(waits);
}

const SIGNAL = JSON.stringify({
  title: '\u{1F6A8} BUY EUR/USD',
  body: 'Entry 1.08432 · Stop 1.08192',
  tag: 'signal:abc-1',
  url: '/pair/EURUSD',
});

describe('the worker registers the push handlers at all', () => {
  it('listens for push, notificationclick and pushsubscriptionchange', () => {
    const { listeners } = loadWorker();
    expect([...listeners.keys()]).toEqual(
      expect.arrayContaining(['push', 'notificationclick', 'pushsubscriptionchange']),
    );
  });
});

describe('push', () => {
  it('shows the payload it was given', async () => {
    const w = loadWorker();
    await push(w, SIGNAL);
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0].title).toBe('\u{1F6A8} BUY EUR/USD');
    expect(w.shown[0].body).toBe('Entry 1.08432 · Stop 1.08192');
    expect(w.shown[0].tag).toBe('signal:abc-1');
    expect(w.shown[0].data).toEqual({ url: '/pair/EURUSD' });
  });

  /**
   * THE PROMISE THE SUBSCRIPTION MAKES.
   *
   * `userVisibleOnly: true` tells the browser every push shows a notification.
   * Break it and Chrome substitutes "This site has been updated in the
   * background", which looks like a bug and cannot be styled away. So none of
   * these may result in zero notifications.
   */
  it('still shows something when the payload will not parse', async () => {
    const w = loadWorker();
    await w.listeners.get('push')({
      data: { json: () => JSON.parse('not json{{{') },
      waitUntil: async (p) => p,
    });
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0].title).toBe('Ichialgo');
  });

  it('still shows something when there is no payload at all', async () => {
    const w = loadWorker();
    await push(w, undefined);
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0].title).toBe('Ichialgo');
  });

  it('still shows something when the fields are the wrong types', async () => {
    const w = loadWorker();
    await push(w, JSON.stringify({ title: 42, body: null, tag: {}, url: [] }));
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0].title).toBe('Ichialgo');
    expect(w.shown[0].tag).toBeUndefined();
  });

  it('still shows something when the fields are empty strings', async () => {
    const w = loadWorker();
    await push(w, JSON.stringify({ title: '', body: '', url: '' }));
    expect(w.shown[0].title).toBe('Ichialgo');
    expect(w.shown[0].body).toBeTruthy();
  });

  /**
   * A tap must not be able to leave the origin. The url arrives over the
   * network, and an absolute one here would make a notification a redirect to
   * anywhere.
   */
  it('refuses a url that is not a path on this origin', async () => {
    for (const url of ['https://evil.test/x', '//evil.test/x', 'javascript:alert(1)', 'data:text/html,x']) {
      const w = loadWorker();
      await push(w, JSON.stringify({ title: 't', body: 'b', url }));
      expect(w.shown[0].data.url, url).toBe('/');
    }
  });

  it('does not re-alert when replacing a notification with the same tag', async () => {
    const w = loadWorker();
    await push(w, SIGNAL);
    expect(w.shown[0].renotify).toBe(false);
  });

  it('carries the app icon so the notification is recognisable', async () => {
    const w = loadWorker();
    await push(w, SIGNAL);
    expect(w.shown[0].icon).toBe('/icon-192.png');
  });
});

describe('notificationclick', () => {
  const click = async (w, url, wins) => {
    w.self.clients.matchAll = vi.fn(async () => wins);
    const waits = [];
    const close = vi.fn();
    await w.listeners.get('notificationclick')({
      notification: { close, data: { url } },
      waitUntil: (p) => waits.push(p),
    });
    await Promise.all(waits);
    return { close };
  };

  it('closes the notification', async () => {
    const w = loadWorker();
    const { close } = await click(w, '/pair/EURUSD', []);
    expect(close).toHaveBeenCalled();
  });

  /** Somebody with the page already open should not get a second copy. */
  it('focuses a window already on that page', async () => {
    const w = loadWorker();
    const focus = vi.fn();
    await click(w, '/pair/EURUSD', [{ url: 'https://ichialgo.world/pair/EURUSD', focus }]);
    expect(focus).toHaveBeenCalled();
    expect(w.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it('navigates an open window that is on a different page', async () => {
    const w = loadWorker();
    const focus = vi.fn();
    const navigate = vi.fn(async () => ({ focus }));
    await click(w, '/pair/EURUSD', [{ url: 'https://ichialgo.world/history', navigate, focus }]);
    expect(navigate).toHaveBeenCalledWith('/pair/EURUSD');
    expect(w.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window when nothing is open', async () => {
    const w = loadWorker();
    await click(w, '/pair/EURUSD', []);
    expect(w.self.clients.openWindow).toHaveBeenCalledWith('/pair/EURUSD');
  });

  it('falls back to the home page when the notification carries no url', async () => {
    const w = loadWorker();
    await click(w, undefined, []);
    expect(w.self.clients.openWindow).toHaveBeenCalledWith('/');
  });
});

describe('the fetch rule the worker exists to enforce', () => {
  /** Still true after adding push: /api must never be served from cache. */
  it('does not handle /api at all', () => {
    const w = loadWorker();
    const respondWith = vi.fn();
    w.listeners.get('fetch')({
      request: { method: 'GET', url: 'https://ichialgo.world/api/signals', mode: 'cors' },
      respondWith,
    });
    expect(respondWith).not.toHaveBeenCalled();
  });
});
