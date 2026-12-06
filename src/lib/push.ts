/**
 * Turning notifications on, and the five reasons it may not be possible.
 *
 * All of this is pulled out of the component for the same reason as
 * install.ts: it is entirely edge cases, none of them reproducible by hand,
 * and most of them only happen on a device that is not this one.
 *
 * THE ONE THAT CATCHES EVERYBODY: iOS
 * ───────────────────────────────────
 * Safari on iOS supports Web Push from 16.4, but ONLY in a web app that has
 * been added to the home screen. In a normal Safari tab `PushManager` exists,
 * `Notification.requestPermission` exists, and subscribing throws. So the
 * check cannot be feature detection alone — it has to know it is iOS and not
 * yet installed, and say so, or an iPhone user taps a button that silently
 * fails and concludes the site is broken.
 *
 * PERMISSION IS ASKED ONCE, EVER
 * ──────────────────────────────
 * 'denied' is close to permanent: nothing on the page can re-ask, and the only
 * route back is through browser settings. That is why nothing here ever
 * prompts on load — the permission dialog must be the direct result of
 * somebody pressing a button, or the one chance gets spent on a visitor who
 * had not decided yet.
 */
import { isIosSafari, isStandalone } from './install';

/**
 * The window, with the globals this file reads.
 *
 * `Notification` is a global rather than a property of the DOM's `Window`
 * type, which is correct of the DOM types and unhelpful here: the window is
 * passed in so these functions can be driven in a test, and that only works if
 * everything they touch comes through it.
 */
type PushWindow = Window & { Notification: typeof Notification };

export type PushState =
  /** No service worker, no PushManager, or no Notification API. */
  | 'unsupported'
  /** iOS Safari in a tab: possible, but only once added to the home screen. */
  | 'needs-install'
  /** The server has no VAPID keys, so there is nothing to subscribe to. */
  | 'unconfigured'
  /** Permission refused. Only the browser's own settings can undo this. */
  | 'blocked'
  /** Everything is ready and this browser is not subscribed. */
  | 'off'
  /** Subscribed. */
  | 'on';

/** What the server says about push: whether it is on, and the key to use. */
export interface PushServer {
  enabled: boolean;
  key: string | null;
}

/**
 * Can this browser do Web Push at all?
 *
 * `PushManager` on the window is the honest test — a browser with service
 * workers but no push (older Safari, some embedded webviews) has the first
 * and not the second.
 */
export function pushSupported(win: Window = window): boolean {
  return (
    'serviceWorker' in win.navigator && 'PushManager' in win && 'Notification' in win
  );
}

/**
 * The base64url VAPID key as the bytes `subscribe()` wants.
 *
 * The spec allows a base64url string here and Chrome accepts one, but Safari
 * has historically not, and a BufferSource is correct everywhere. Converting
 * is six lines; debugging why subscribing fails on one browser is not.
 */
export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  /**
   * Backed by an explicit ArrayBuffer rather than `new Uint8Array(n)`, whose
   * type is ArrayBufferLike and so could in principle be a SharedArrayBuffer -
   * which `applicationServerKey` does not accept.
   */
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Work out which of the six states this browser is in.
 *
 * Order matters. The iOS-in-a-tab case is checked BEFORE permission, because
 * on that device permission can read 'default' while subscribing is impossible
 * — asking first would spend the prompt to no purpose.
 */
export function decidePushState(input: {
  supported: boolean;
  iosSafari: boolean;
  standalone: boolean;
  serverEnabled: boolean;
  permission: NotificationPermission;
  subscribed: boolean;
}): PushState {
  if (!input.supported) return input.iosSafari && !input.standalone ? 'needs-install' : 'unsupported';
  if (input.iosSafari && !input.standalone) return 'needs-install';
  if (!input.serverEnabled) return 'unconfigured';
  if (input.permission === 'denied') return 'blocked';
  return input.subscribed ? 'on' : 'off';
}

/** Ask the server whether push is configured, and for the public key. */
export async function readPushServer(): Promise<PushServer> {
  try {
    const res = await fetch('/api/push', { cache: 'no-store' });
    if (!res.ok) return { enabled: false, key: null };
    const out = (await res.json()) as { enabled?: boolean; key?: string | null };
    return { enabled: out.enabled === true, key: out.key ?? null };
  } catch {
    return { enabled: false, key: null };
  }
}

/**
 * Read the current state without asking for anything.
 *
 * Safe to call on load: it touches no permission prompt and subscribes to
 * nothing. `Notification.permission` is a plain read.
 */
export async function currentPushState(win: PushWindow = window as PushWindow): Promise<PushState> {
  const supported = pushSupported(win);
  const iosSafari = isIosSafari(win.navigator.userAgent);
  const standalone = isStandalone(win);

  if (!supported) {
    return decidePushState({
      supported: false,
      iosSafari,
      standalone,
      serverEnabled: false,
      permission: 'default',
      subscribed: false,
    });
  }

  const server = await readPushServer();
  let subscribed = false;
  try {
    const reg = await win.navigator.serviceWorker.ready;
    subscribed = (await reg.pushManager.getSubscription()) !== null;
  } catch {
    subscribed = false;
  }

  return decidePushState({
    supported,
    iosSafari,
    standalone,
    serverEnabled: server.enabled,
    permission: win.Notification.permission,
    subscribed,
  });
}

/**
 * Subscribe this browser.
 *
 * Must be called from a user gesture — see the header. Returns the new state
 * so the caller never has to guess what happened: a refused prompt lands on
 * 'blocked', not on an error.
 */
export async function enablePush(win: PushWindow = window as PushWindow): Promise<{ state: PushState; error?: string }> {
  if (!pushSupported(win)) return { state: 'unsupported' };

  const server = await readPushServer();
  if (!server.enabled || !server.key) return { state: 'unconfigured' };

  const permission = await win.Notification.requestPermission();
  if (permission !== 'granted') return { state: permission === 'denied' ? 'blocked' : 'off' };

  try {
    const reg = await win.navigator.serviceWorker.ready;
    // An existing subscription is reused rather than replaced: re-subscribing
    // would issue a new endpoint and leave the old row to be pruned later.
    const sub =
      (await reg.pushManager.getSubscription()) ??
      (await reg.pushManager.subscribe({
        // Promises the browser that every push shows a notification. The
        // service worker holds up that promise unconditionally.
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(server.key),
      }));

    const res = await fetch('/api/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });
    if (!res.ok) {
      // The server would not store it, so this browser holds a subscription
      // nothing will ever send to. Undo it rather than report success.
      await sub.unsubscribe().catch(() => undefined);
      return { state: 'off', error: 'The server would not save that subscription.' };
    }
    return { state: 'on' };
  } catch (e) {
    return { state: 'off', error: e instanceof Error ? e.message : 'Could not subscribe.' };
  }
}

/**
 * Unsubscribe this browser.
 *
 * Both halves, and the browser's half first: if the server call fails, the
 * device has still stopped receiving — which is what was asked for — and the
 * stale row is pruned by the first send that 410s on it.
 */
export async function disablePush(win: Window = window): Promise<{ state: PushState; error?: string }> {
  try {
    const reg = await win.navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return { state: 'off' };

    const { endpoint } = sub;
    await sub.unsubscribe();
    await fetch('/api/push', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    }).catch(() => undefined);
    return { state: 'off' };
  } catch (e) {
    return { state: 'on', error: e instanceof Error ? e.message : 'Could not unsubscribe.' };
  }
}
