/**
 * The subscribe/unsubscribe logic, kept out of api/ so it can be tested.
 *
 * api/ files are route entry points that nothing imports, so nothing in the
 * test suite covers them - the same reason server/scanAuth.mjs exists apart
 * from api/scan.js. Auth and input validation that nothing tests is auth and
 * input validation that nobody checked.
 *
 * THIS ENDPOINT IS PUBLIC, AND HAS TO BE
 * ──────────────────────────────────────
 * Anyone may subscribe: that is the product. There is no account to attach a
 * subscription to and deliberately none - see db/migrations/0015. So the
 * defence is not authentication, it is that a subscription is worth nothing to
 * whoever creates it. An endpoint is a capability to show a notification on
 * ONE device that already agreed to receive them, it grants no read access to
 * anything, and the only thing a flood of them can cost is table size.
 *
 * Which is bounded three ways: the shape is validated here, the table has a
 * hard ceiling here, and anything that never actually works is deleted by
 * prunePushJunk. A real browser's endpoint is ~200 characters from a handful
 * of known services; most junk does not survive the first round of sends.
 */
import { countPushSubs, deletePushSubs, pushSubExists, savePushSub } from './db.mjs';
import { pushConfig } from './push.mjs';

/**
 * The most subscriptions the table will hold.
 *
 * Not a product limit - it is a ceiling on what the public endpoint can cost.
 * Reaching it legitimately would be a very good problem, and the number is
 * then one line to raise; reaching it through abuse costs a bounded amount of
 * storage and leaves existing subscribers working, which is the right way
 * round. Refusing the NEW one rather than evicting an old one matters: eviction
 * would let anybody push real subscribers out of the table.
 */
export const MAX_SUBS = 20_000;

/** Base64url, which is how the browser hands over both keys. */
const B64URL = /^[A-Za-z0-9_-]+=*$/;

/**
 * Check a subscription is the shape a browser produces.
 *
 * Lengths are capped because every one of these is stored: a real p256dh is a
 * 65-byte point (88 base64 characters) and a real auth secret is 16 bytes (24),
 * so the caps are loose enough for any future encoding and tight enough that
 * the field cannot be used as free storage.
 */
export function validateSubscription(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, why: 'Expected a subscription object.' };
  }
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
  const keys = input.keys && typeof input.keys === 'object' ? input.keys : {};
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';

  if (!endpoint || endpoint.length > 600) return { ok: false, why: 'Bad endpoint.' };
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, why: 'Bad endpoint.' };
  }
  // https only. A push service is always https, and accepting anything else
  // would make this a small open redirect-ish fetcher on every scan.
  if (url.protocol !== 'https:') return { ok: false, why: 'Bad endpoint.' };

  if (!p256dh || p256dh.length > 200 || !B64URL.test(p256dh)) return { ok: false, why: 'Bad keys.' };
  if (!auth || auth.length > 100 || !B64URL.test(auth)) return { ok: false, why: 'Bad keys.' };

  return { ok: true, sub: { endpoint, p256dh, auth } };
}

/**
 * What the client needs to subscribe: whether push is on, and the public key.
 *
 * The key is SERVED rather than built into the bundle on purpose. Baked in, it
 * would be fixed per deploy, and rotating VAPID keys - the one operation that
 * invalidates every existing subscription - would need a rebuild to take
 * effect, with the old key live in anybody's cached bundle meanwhile. It is a
 * public key; there is nothing to protect.
 */
export function pushState(env = process.env) {
  const cfg = pushConfig(env);
  return { ok: true, enabled: cfg.enabled, key: cfg.publicKey };
}

/** Remember a subscription. */
export async function subscribe(body, env = process.env) {
  if (!pushConfig(env).enabled) {
    return { status: 503, body: { ok: false, error: 'PUSH_OFF', errorMessage: 'Push is not configured.' } };
  }
  const checked = validateSubscription(body?.subscription ?? body);
  if (!checked.ok) {
    return { status: 400, body: { ok: false, error: 'BAD_SUBSCRIPTION', errorMessage: checked.why } };
  }
  // Counted before inserting, so the ceiling cannot be walked past one row at
  // a time. A re-subscribe from a browser already in the table is an update
  // and does not grow it, so it is let through regardless.
  if ((await countPushSubs(env)) >= MAX_SUBS) {
    // An existing subscriber re-subscribing must keep working even then: the
    // alternative is that a full table silently breaks everybody's
    // notifications the next time their browser rotates its keys.
    if (!(await pushSubExists(checked.sub.endpoint, env))) {
      return { status: 503, body: { ok: false, error: 'FULL', errorMessage: 'Not accepting new subscriptions.' } };
    }
  }
  await savePushSub(checked.sub, env);
  return { status: 200, body: { ok: true } };
}

/**
 * Forget a subscription.
 *
 * Needs no authentication for the same reason subscribing does not: knowing
 * the endpoint is the only thing it proves, and the only thing it can do is
 * stop that one device being notified - which that device can do anyway by
 * revoking permission. There is nothing here to steal and nothing to escalate.
 */
export async function unsubscribe(body, env = process.env) {
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : '';
  if (!endpoint || endpoint.length > 600) {
    return { status: 400, body: { ok: false, error: 'BAD_ENDPOINT', errorMessage: 'Bad endpoint.' } };
  }
  const gone = await deletePushSubs([endpoint], env);
  // 200 whether or not a row existed: an unsubscribe for something already
  // forgotten has achieved what it asked for, and answering differently would
  // turn this into an oracle for whether an endpoint is subscribed.
  return { status: 200, body: { ok: true, removed: gone } };
}
