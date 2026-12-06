/**
 * Which of the six push states a browser is in.
 *
 * All of these are devices this test is not running on, which is exactly why
 * the decision is a pure function: the iPhone-in-a-Safari-tab case is the one
 * that catches everybody and the one that cannot be reproduced by hand here.
 */
import { describe, expect, it } from 'vitest';
import { decidePushState, pushSupported, urlBase64ToUint8Array } from './push';

const base = {
  supported: true,
  iosSafari: false,
  standalone: false,
  serverEnabled: true,
  permission: 'default' as NotificationPermission,
  subscribed: false,
};

describe('decidePushState', () => {
  it('is off when everything is ready and nothing is subscribed', () => {
    expect(decidePushState(base)).toBe('off');
  });

  it('is on when subscribed', () => {
    expect(decidePushState({ ...base, subscribed: true, permission: 'granted' })).toBe('on');
  });

  it('is unsupported on a browser with no push', () => {
    expect(decidePushState({ ...base, supported: false })).toBe('unsupported');
  });

  it('is unconfigured when the deployment has no VAPID keys', () => {
    expect(decidePushState({ ...base, serverEnabled: false })).toBe('unconfigured');
  });

  it('is blocked once permission is denied', () => {
    expect(decidePushState({ ...base, permission: 'denied' })).toBe('blocked');
  });

  /**
   * THE CASE THAT ORDERS THIS FUNCTION.
   *
   * iOS supports Web Push from 16.4 but only in a home-screen app. In a Safari
   * tab PushManager and Notification both exist and subscribing throws, so the
   * install state has to be checked BEFORE permission — otherwise an iPhone
   * user is shown a button that spends their one permission prompt and then
   * fails.
   */
  it('asks an iPhone in a Safari tab to install first', () => {
    expect(decidePushState({ ...base, iosSafari: true, standalone: false })).toBe('needs-install');
  });

  it('still asks to install when the tab reports no push support at all', () => {
    // Older iOS: no PushManager in a tab. The advice is the same, and saying
    // "unsupported" would be wrong — installing fixes it.
    expect(decidePushState({ ...base, supported: false, iosSafari: true })).toBe('needs-install');
  });

  it('offers it normally once the iOS app is installed', () => {
    expect(decidePushState({ ...base, iosSafari: true, standalone: true })).toBe('off');
  });

  /** Permission must not be consulted before the install state on iOS. */
  it('prefers needs-install over blocked on an uninstalled iPhone', () => {
    expect(
      decidePushState({ ...base, iosSafari: true, standalone: false, permission: 'denied' }),
    ).toBe('needs-install');
  });

  /** Nothing to subscribe to beats everything except the install advice. */
  it('prefers unconfigured over blocked', () => {
    expect(decidePushState({ ...base, serverEnabled: false, permission: 'denied' })).toBe(
      'unconfigured',
    );
  });
});

describe('pushSupported', () => {
  const win = (over: Record<string, unknown>) =>
    ({ navigator: {}, ...over }) as unknown as Window;

  it('needs all three of serviceWorker, PushManager and Notification', () => {
    expect(pushSupported(win({ navigator: { serviceWorker: {} }, PushManager: {}, Notification: {} }))).toBe(true);
  });

  /** A browser with service workers but no push: older Safari, some webviews. */
  it('is false with a service worker but no PushManager', () => {
    expect(pushSupported(win({ navigator: { serviceWorker: {} }, Notification: {} }))).toBe(false);
  });

  it('is false with no service worker', () => {
    expect(pushSupported(win({ PushManager: {}, Notification: {} }))).toBe(false);
  });

  it('is false with no Notification API', () => {
    expect(pushSupported(win({ navigator: { serviceWorker: {} }, PushManager: {} }))).toBe(false);
  });
});

describe('urlBase64ToUint8Array', () => {
  /**
   * A real VAPID public key is an uncompressed P-256 point: 65 bytes, starting
   * with 0x04. Getting this wrong produces a subscription that cannot be
   * decrypted rather than an error, so the length is worth pinning.
   */
  it('decodes a VAPID-shaped key to 65 bytes', () => {
    const bytes = new Uint8Array(65);
    bytes[0] = 4;
    for (let i = 1; i < 65; i++) bytes[i] = i;
    const b64url = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const out = urlBase64ToUint8Array(b64url);
    expect(out).toHaveLength(65);
    expect(out[0]).toBe(4);
    expect([...out]).toEqual([...bytes]);
  });

  /** Base64url drops padding; atob needs it back. */
  it('restores stripped padding', () => {
    expect([...urlBase64ToUint8Array('QQ')]).toEqual([0x41]);
    expect([...urlBase64ToUint8Array('QUI')]).toEqual([0x41, 0x42]);
  });

  it('translates the url-safe alphabet', () => {
    // 0xfb 0xff encodes as "+/8=" in standard base64 and "-_8" in base64url.
    expect([...urlBase64ToUint8Array('-_8')]).toEqual([0xfb, 0xff]);
  });

  /** Must be backed by a plain ArrayBuffer: applicationServerKey rejects SAB. */
  it('is backed by an ArrayBuffer', () => {
    expect(urlBase64ToUint8Array('QQ').buffer).toBeInstanceOf(ArrayBuffer);
  });
});
