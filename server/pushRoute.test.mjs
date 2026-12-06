/**
 * The public subscribe endpoint, against a real PostgreSQL server.
 *
 * This is the one route in the project with no authentication, so what is
 * tested here is the input validation and the ceiling that stand in its place
 * — plus the two pruners, which are the only things keeping the table from
 * being free storage for whoever finds the endpoint.
 *
 * Needs TEST_DATABASE_URL; skipped without it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  countPushSubs,
  deletePushSubs,
  listPushSubs,
  markPushResults,
  migrate,
  prunePushJunk,
  pushSubExists,
  resetClient,
  savePushSub,
  setDriver,
} from './db.mjs';
import { createSchemaPool, pgDriver } from './pgTestHarness.mjs';
import { pushState, subscribe, unsubscribe, validateSubscription } from './pushRoute.mjs';

const URL_ = process.env.TEST_DATABASE_URL;
const run = URL_ ? describe : describe.skip;

const VAPID = {
  DATABASE_URL: URL_,
  VAPID_PUBLIC_KEY: 'BPublicKey',
  VAPID_PRIVATE_KEY: 'privateKey',
  VAPID_SUBJECT: 'mailto:ops@ichialgo.world',
};

const good = (n = 1) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/abc${n}`,
  keys: { p256dh: 'BKxQ_notARealKey-butBase64url', auth: 'c2VjcmV0LWF1dGg' },
});

describe('validateSubscription', () => {
  it('accepts what a browser actually produces', () => {
    expect(validateSubscription(good()).ok).toBe(true);
  });

  it('refuses anything that is not an object', () => {
    for (const bad of [null, undefined, 'x', 42, []]) {
      expect(validateSubscription(bad).ok, String(bad)).toBe(false);
    }
  });

  /**
   * https only. A push service is always https, and accepting other schemes
   * would make this a small arbitrary fetcher running on every scan.
   */
  it('refuses a non-https endpoint', () => {
    for (const scheme of ['http://a.test/x', 'file:///etc/passwd', 'ftp://a.test/x', 'javascript:alert(1)']) {
      expect(validateSubscription({ ...good(), endpoint: scheme }).ok, scheme).toBe(false);
    }
  });

  it('refuses an unparseable endpoint', () => {
    expect(validateSubscription({ ...good(), endpoint: 'not a url' }).ok).toBe(false);
  });

  /** Every field here is stored, so none of them may be free storage. */
  it('refuses oversized fields', () => {
    expect(validateSubscription({ ...good(), endpoint: `https://a.test/${'x'.repeat(700)}` }).ok).toBe(false);
    expect(validateSubscription({ ...good(), keys: { p256dh: 'A'.repeat(300), auth: 'ok' } }).ok).toBe(false);
    expect(validateSubscription({ ...good(), keys: { p256dh: 'ok', auth: 'A'.repeat(200) } }).ok).toBe(false);
  });

  it('refuses keys that are not base64url', () => {
    expect(validateSubscription({ ...good(), keys: { p256dh: 'has spaces', auth: 'ok' } }).ok).toBe(false);
    expect(validateSubscription({ ...good(), keys: { p256dh: 'ok', auth: 'has/slash+plus' } }).ok).toBe(false);
  });

  it('refuses a subscription with no keys at all', () => {
    expect(validateSubscription({ endpoint: 'https://a.test/x' }).ok).toBe(false);
  });
});

describe('pushState', () => {
  /** The key is served, not bundled, so rotating it needs no rebuild. */
  it('reports the public key when configured, and never the private one', () => {
    const out = pushState(VAPID);
    expect(out).toEqual({ ok: true, enabled: true, key: 'BPublicKey' });
    expect(JSON.stringify(out)).not.toContain('privateKey');
  });

  it('reports disabled with no keys', () => {
    expect(pushState({})).toEqual({ ok: true, enabled: false, key: null });
  });
});

run('subscribe and unsubscribe', () => {
  let pool;
  let restoreDriver;

  beforeAll(async () => {
    pool = await createSchemaPool(URL_, 'push_route_test');
    restoreDriver = setDriver(() => pgDriver(pool));
    // The whole directory, read rather than listed: a new migration is then
    // exercised here the moment it is added.
    const dir = new URL('../db/migrations/', import.meta.url);
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((name) => ({ name, text: readFileSync(join(dir.pathname, name), 'utf8') }));
    await migrate(files, VAPID);
  });

  afterAll(async () => {
    if (restoreDriver) setDriver(restoreDriver);
    resetClient();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('truncate push_subs');
  });

  it('refuses everything when push is not configured', async () => {
    const out = await subscribe(good(), { DATABASE_URL: URL_ });
    expect(out.status).toBe(503);
    expect(await countPushSubs(VAPID)).toBe(0);
  });

  it('stores a subscription and finds it again', async () => {
    const out = await subscribe(good(1), VAPID);
    expect(out.status).toBe(200);
    expect(await countPushSubs(VAPID)).toBe(1);
    expect(await pushSubExists(good(1).endpoint, VAPID)).toBe(true);

    const [row] = await listPushSubs(VAPID);
    expect(row.p256dh).toBe(good(1).keys.p256dh);
    expect(row.auth).toBe(good(1).keys.auth);
  });

  it('accepts the subscription nested or bare', async () => {
    expect((await subscribe({ subscription: good(1) }, VAPID)).status).toBe(200);
    expect((await subscribe(good(2), VAPID)).status).toBe(200);
    expect(await countPushSubs(VAPID)).toBe(2);
  });

  it('refuses a bad subscription without writing anything', async () => {
    const out = await subscribe({ ...good(), endpoint: 'http://insecure.test/x' }, VAPID);
    expect(out.status).toBe(400);
    expect(await countPushSubs(VAPID)).toBe(0);
  });

  /**
   * A browser re-subscribes on its own schedule and may have re-generated its
   * keys. A row holding the OLD keys for a live endpoint encrypts a payload the
   * device cannot decrypt — a notification that silently never appears.
   */
  it('overwrites the keys when the same endpoint subscribes again', async () => {
    await subscribe(good(1), VAPID);
    await subscribe({ ...good(1), keys: { p256dh: 'BRotatedKey', auth: 'bmV3LWF1dGg' } }, VAPID);
    expect(await countPushSubs(VAPID)).toBe(1);
    const [row] = await listPushSubs(VAPID);
    expect(row.p256dh).toBe('BRotatedKey');
  });

  /** Subscribing is a request, not evidence the endpoint works. */
  it('does not mark a brand new subscription as having worked', async () => {
    await subscribe(good(1), VAPID);
    const n = await prunePushJunk(0, VAPID);
    expect(n).toBe(1);
  });

  it('forgets a subscription on unsubscribe', async () => {
    await subscribe(good(1), VAPID);
    const out = await unsubscribe({ endpoint: good(1).endpoint }, VAPID);
    expect(out.status).toBe(200);
    expect(out.body.removed).toBe(1);
    expect(await countPushSubs(VAPID)).toBe(0);
  });

  /**
   * 200 either way, deliberately: answering differently would turn this into
   * an oracle for whether a given endpoint is subscribed.
   */
  it('answers the same for an endpoint it never knew', async () => {
    const out = await unsubscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/never' }, VAPID);
    expect(out.status).toBe(200);
    expect(out.body.removed).toBe(0);
  });

  it('refuses an unsubscribe with no endpoint', async () => {
    expect((await unsubscribe({}, VAPID)).status).toBe(400);
    expect((await unsubscribe({ endpoint: 'x'.repeat(700) }, VAPID)).status).toBe(400);
  });

  it('leaves other subscriptions alone when one unsubscribes', async () => {
    await subscribe(good(1), VAPID);
    await subscribe(good(2), VAPID);
    await unsubscribe({ endpoint: good(1).endpoint }, VAPID);
    const rows = await listPushSubs(VAPID);
    expect(rows.map((r) => r.endpoint)).toEqual([good(2).endpoint]);
  });

  describe('prunePushJunk', () => {
    /**
     * The hole this closes: an endpoint with a made-up hostname fails DNS,
     * which has no status code, so it classifies 'soft' and would be retried
     * for ever. Without this the public endpoint is free storage.
     */
    it('deletes a subscription that has never worked and keeps failing', async () => {
      await subscribe(good(1), VAPID);
      for (let i = 0; i < 10; i++) {
        await markPushResults({ soft: [good(1).endpoint] }, VAPID);
      }
      expect(await prunePushJunk(10, VAPID)).toBe(1);
      expect(await countPushSubs(VAPID)).toBe(0);
    });

    /**
     * THE GUARD THAT MAKES IT SAFE. A real device that has worked once is kept
     * however badly it is failing now — a push service outage must not cost the
     * subscriber list.
     */
    it('never deletes a subscription that has worked, however many failures', async () => {
      await subscribe(good(1), VAPID);
      await markPushResults({ ok: [good(1).endpoint] }, VAPID);
      for (let i = 0; i < 100; i++) {
        await markPushResults({ soft: [good(1).endpoint] }, VAPID);
      }
      expect(await prunePushJunk(10, VAPID)).toBe(0);
      expect(await countPushSubs(VAPID)).toBe(1);
    });

    it('resets the failure count when a subscription works again', async () => {
      await subscribe(good(1), VAPID);
      await markPushResults({ soft: [good(1).endpoint] }, VAPID);
      await markPushResults({ soft: [good(1).endpoint] }, VAPID);
      await markPushResults({ ok: [good(1).endpoint] }, VAPID);
      // Back to zero, so the threshold is about CONSECUTIVE failures.
      expect(await prunePushJunk(1, VAPID)).toBe(0);
    });

    it('keeps a failing subscription below the threshold', async () => {
      await subscribe(good(1), VAPID);
      await markPushResults({ soft: [good(1).endpoint] }, VAPID);
      expect(await prunePushJunk(10, VAPID)).toBe(0);
      expect(await countPushSubs(VAPID)).toBe(1);
    });
  });

  describe('deletePushSubs', () => {
    it('removes several at once and reports how many existed', async () => {
      await subscribe(good(1), VAPID);
      await subscribe(good(2), VAPID);
      const n = await deletePushSubs([good(1).endpoint, good(2).endpoint, 'https://a.test/nope'], VAPID);
      expect(n).toBe(2);
    });

    it('is a no-op on an empty list rather than deleting everything', async () => {
      await savePushSub({ endpoint: good(1).endpoint, p256dh: 'k', auth: 'a' }, VAPID);
      expect(await deletePushSubs([], VAPID)).toBe(0);
      expect(await countPushSubs(VAPID)).toBe(1);
    });
  });
});

/**
 * The admin's test notification.
 *
 * Its one real hazard is that it reaches EVERY subscriber - a subscription
 * carries no identity, so there is no way to target one person. What is
 * checked here is therefore that the message cannot be mistaken for a trade,
 * and that it reports enough to tell the failure modes apart.
 */
describe('sendTestPush', () => {
  it('refuses, rather than pretending, when push is not configured', async () => {
    const { sendTestPush } = await import('./admin.mjs');
    const out = await sendTestPush({ DATABASE_URL: 'x' });
    expect(out.ok).toBe(false);
    expect(out.error).toBe('PUSH_OFF');
  });

  it('is worded so it cannot be read as a signal', async () => {
    const { formatPush } = await import('./push.mjs');
    const out = formatPush({ kind: 'test', at: 1 });
    expect(out.title.toLowerCase()).toContain('test');
    expect(out.body.toLowerCase()).toContain('not a signal');
    // None of the things that make a notification look tradeable.
    expect(`${out.title} ${out.body}`).not.toMatch(/\bBUY\b|\bSELL\b|Entry|Stop|TP\d/);
    expect(out.url).toBe('/');
  });

  /** Two tests in a row are two notifications, not one replacing the other. */
  it('gives each test its own tag', async () => {
    const { formatPush } = await import('./push.mjs');
    expect(formatPush({ kind: 'test', at: 1 }).tag).not.toBe(formatPush({ kind: 'test', at: 2 }).tag);
  });

  /**
   * The scanner must never emit it. It is a push-only kind, and Telegram has
   * no formatter for it - if it ever reached the scanner's event list, the
   * group would get nothing while every phone got a test.
   */
  it('is not an event the scanner can emit', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./scanner.mjs', import.meta.url), 'utf8');
    expect(src).not.toMatch(/events\.push\(\{\s*kind:\s*'test'/);
  });
});
