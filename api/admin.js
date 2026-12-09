/**
 * POST /api/admin — the one write path a person drives.
 *
 * Actions travel in the JSON body rather than the path, because a static
 * file is the only route shape this project trusts: a [...path] catch-all
 * needs at least one segment after the prefix, and getting that wrong is
 * what made /api/yahoo-chart 404 in production once.
 *
 *   { "action": "close", "id": "...", "result": "tp2", "exitPrice": 0.659 }
 *
 * AUTHENTICATION
 * ──────────────
 * A bearer token matching ADMIN_TOKEN, compared in constant time. This is a
 * SEPARATE secret from SCANNER_TOKEN on purpose: the scan token lives in a
 * cron service's configuration and is handled by machines, while this one is
 * pasted into a browser and kept there. Sharing one secret between them
 * would mean rotating the cron to revoke a browser, and the two have very
 * different exposure.
 *
 * Closed by default: with no ADMIN_TOKEN configured the endpoint refuses
 * everything, so a deployment that has not been set up cannot be driven by
 * whoever finds it first.
 *
 * Attempts are rate limited and the token has a minimum length — see
 * server/adminAuth.mjs, including why a correct token is never locked out.
 */
import { isConfigured } from '../server/db.mjs';
import { bearerOf } from '../server/scanAuth.mjs';
import { authoriseAdmin } from '../server/adminAuth.mjs';
import { backtest, closeByHand, pushStatus, readEntrySwitches, readFreezeWindows, sendTestPush, setEntrySwitches, setFreezeWindows } from '../server/admin.mjs';

export const config = { api: { bodyParser: false } };

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/**
 * Read the body ourselves.
 *
 * bodyParser is off across this project's routes, and rather than make this
 * one the exception — and depend on the platform parsing it the way we
 * expect — the stream is read here. Capped, because an unbounded read on a
 * public endpoint is a way to be kept busy.
 */
async function readJson(req, limitBytes = 16 * 1024) {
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
  if (req.method !== 'POST') {
    return send(res, 405, { error: 'METHOD_NOT_ALLOWED', errorMessage: 'POST only.' });
  }

  /**
   * Token, token length and attempt rate, all behind one call. The logic
   * lives in server/ because api/ is not covered by the test suite — Vercel
   * treats these files as entry points and nothing imports them, so auth
   * written here would be auth nobody checked.
   */
  const allowed = await authoriseAdmin(req.headers, bearerOf(req.headers), process.env);
  if (!allowed.ok) return send(res, allowed.status, allowed.body);

  if (!isConfigured()) {
    return send(res, 503, { error: 'NOT_CONFIGURED', errorMessage: 'DATABASE_URL is not set.' });
  }

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return send(res, 400, { error: 'BAD_BODY', errorMessage: err?.message || 'Unreadable body.' });
  }

  try {
    if (body?.action === 'close') {
      const out = await closeByHand(
        { id: body.id, result: body.result, exitPrice: body.exitPrice },
        process.env,
      );
      return send(res, out.ok ? 200 : 400, out);
    }
    if (body?.action === 'entries') {
      return send(res, 200, { ok: true, entries: await readEntrySwitches(process.env) });
    }
    if (body?.action === 'pushStatus') {
      return send(res, 200, await pushStatus(process.env));
    }
    if (body?.action === 'testPush') {
      const out = await sendTestPush(process.env);
      return send(res, out.ok ? 200 : 400, out);
    }
    if (body?.action === 'freezes') {
      return send(res, 200, await readFreezeWindows(process.env));
    }
    if (body?.action === 'setFreezes') {
      const out = await setFreezeWindows(body.freezes, process.env);
      return send(res, out.ok ? 200 : 400, out);
    }
    if (body?.action === 'backtest') {
      const out = await backtest(body.entries, process.env);
      return send(res, out.ok ? 200 : 400, out);
    }
    if (body?.action === 'setEntries') {
      const out = await setEntrySwitches(body.entries, process.env);
      return send(res, out.ok ? 200 : 400, out);
    }
    return send(res, 400, {
      error: 'UNKNOWN_ACTION',
      errorMessage:
        "action must be 'close', 'entries', 'setEntries', 'freezes', 'setFreezes', " +
        "'pushStatus', 'testPush' or 'backtest'.",
    });
  } catch (err) {
    return send(res, 500, { error: 'ADMIN_FAILED', errorMessage: err?.message || String(err) });
  }
}
