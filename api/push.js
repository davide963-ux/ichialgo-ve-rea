/**
 * /api/push — the subscription endpoint for Web Push.
 *
 *   GET     → { ok, enabled, key }   the VAPID public key, so the client can
 *                                    subscribe without it being baked into a
 *                                    build (see pushState for why)
 *   POST    → { subscription }       remember this browser
 *   DELETE  → { endpoint }           forget it
 *
 * Public, on purpose and with its reasoning in server/pushRoute.mjs: there is
 * no account to attach a subscription to, and an endpoint is a capability to
 * show a notification on one device that has already agreed to receive them.
 * It grants no read access to anything here.
 *
 * The logic lives in server/ because api/ is not covered by the test suite —
 * Vercel treats these files as entry points and nothing imports them.
 */
import { isConfigured } from '../server/db.mjs';
import { pushState, subscribe, unsubscribe } from '../server/pushRoute.mjs';

export const config = { api: { bodyParser: false } };

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // Never cached. The GET carries whether push is configured and which key is
  // current, and a cached copy would hand out a rotated-away key — which
  // produces subscriptions that can never be delivered to.
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/** Capped: a subscription is a few hundred bytes, and this endpoint is public. */
async function readJson(req, limitBytes = 4 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export default async function handler(req, res) {
  if (req.method === 'GET') return send(res, 200, pushState(process.env));

  if (req.method !== 'POST' && req.method !== 'DELETE') {
    return send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', errorMessage: 'GET, POST or DELETE.' });
  }

  if (!isConfigured()) {
    return send(res, 503, { ok: false, error: 'NOT_CONFIGURED', errorMessage: 'DATABASE_URL is not set.' });
  }

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return send(res, 400, { ok: false, error: 'BAD_BODY', errorMessage: err?.message || 'Unreadable body.' });
  }

  try {
    const out = req.method === 'POST' ? await subscribe(body, process.env) : await unsubscribe(body, process.env);
    return send(res, out.status, out.body);
  } catch (err) {
    // The message is deliberately not echoed: this endpoint is public, and a
    // database error naming a column is not something a stranger needs.
    console.error('/api/push failed', err);
    return send(res, 500, { ok: false, error: 'PUSH_FAILED', errorMessage: 'Could not save that.' });
  }
}
