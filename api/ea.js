/**
 * GET /api/ea — the feed an MT5 Expert Advisor mirrors.
 *
 * A separate endpoint from the website's own /api/signals?open=1, and
 * separate for a reason worth stating: the website's payload may change
 * whenever the website does, while this one is read by software installed
 * on other people's terminals that updates when they feel like it. `v` is
 * the promise, and server/eaFeed.mjs is the only place that decides shape.
 *
 * AUTHENTICATION
 * ──────────────
 * A bearer token from EA_TOKENS — a comma-separated list, so a key can be
 * issued per user and one revoked without rotating everyone. A THIRD secret
 * alongside SCANNER_TOKEN and ADMIN_TOKEN: those two are a cron's and an
 * operator's, held by one party each, while these are handed out. Sharing
 * one would mean a subscriber's key could drive the admin endpoint.
 *
 * Closed by default: with EA_TOKENS unset nothing is served.
 */
import { isConfigured, openTrades } from '../server/db.mjs';
import { eaPayload, eaTokenOk } from '../server/eaFeed.mjs';

export const config = { api: { bodyParser: false } };

/**
 * Everything here is no-store, including the successes.
 *
 * The tempting optimisation is a few seconds of shared edge cache: every
 * EA asks the identical question and the scan behind it only moves every
 * five minutes, so one cached copy could serve them all. It is wrong. The
 * response VARIES BY AUTHORIZATION and a shared cache keyed on the URL
 * would hand the authorised feed to a caller with no key at all — which is
 * the entire gate, defeated by a header. Vary: Authorization would split
 * it per token and make the saving close to nothing anyway.
 *
 * The cost of being right is one indexed read of the open trades per poll.
 * At a thirty-second interval that is noise.
 */
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return send(res, 405, { error: 'METHOD_NOT_ALLOWED', errorMessage: 'GET only.' });
  }

  if (!eaTokenOk(req.headers, process.env)) {
    // One message for every reason: an unauthenticated caller learns
    // nothing about whether the feed is even configured.
    return send(res, 401, { error: 'UNAUTHORIZED', errorMessage: 'Not authorised.' });
  }

  if (!isConfigured()) {
    return send(res, 503, { error: 'NOT_CONFIGURED', errorMessage: 'DATABASE_URL is not set.' });
  }

  try {
    return send(res, 200, eaPayload(await openTrades(process.env), { now: Date.now() }));
  } catch (err) {
    console.error('/api/ea failed', err);
    return send(res, 500, { error: 'FAILED', errorMessage: 'Could not read the open trades.' });
  }
}
