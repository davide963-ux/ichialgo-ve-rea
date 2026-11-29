/**
 * POST /api/scan — run one scan and write what it finds to the database.
 *
 * Called by .github/workflows/scan.yml on a schedule, because Vercel's Hobby
 * plan allows one cron firing a day and a 30-minute strategy needs better.
 *
 * AUTHENTICATION NEEDS NO SETUP
 * ─────────────────────────────
 * The workflow proves who it is with a GitHub OIDC token minted for that run,
 * so there is no shared secret to create, paste into two places, keep in step
 * or rotate. `SCANNER_TOKEN` still works if one is configured, for driving
 * the endpoint from anything that is not GitHub Actions.
 *
 * See server/scanAuth.mjs — the decision lives there rather than here because
 * nothing imports this file, so nothing can test it. Vercel treats api/*.js
 * as route entry points only.
 *
 * ?test=1 sends one Telegram message and reports what came back, without
 * scanning or writing anything. See the handler for why that is worth a
 * route of its own.
 *
 * A STATIC file, not a [...path] folder: this route has no path segment after
 * the prefix, and a catch-all requires at least one — the mistake that made
 * /api/yahoo-chart 404 in production once.
 */
import { isConfigured } from '../server/db.mjs';
import { runScan } from '../server/scanner.mjs';
import { authoriseScan } from '../server/scanAuth.mjs';
import { notify, notifyConfig } from '../server/notify.mjs';

export const config = { api: { bodyParser: false } };

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return send(res, 405, { error: 'METHOD_NOT_ALLOWED', errorMessage: 'POST only.' });
  }

  const allowed = await authoriseScan(req.headers, process.env);
  if (!allowed.ok) {
    // The reason goes to the server log, not to the caller: telling an
    // unauthenticated client which check failed only helps them past it.
    console.warn(`/api/scan refused — ${allowed.reason}`);
    return send(res, 401, {
      error: 'UNAUTHORIZED',
      errorMessage:
        'Not authorised. Call this from the repository\'s own GitHub Actions workflow, ' +
        'or send a bearer token matching SCANNER_TOKEN.',
    });
  }

  /**
   * ?test=1 — send one message and report exactly what Telegram said.
   *
   * WHY THIS EXISTS
   * ───────────────
   * A notifier can only be proven by a signal firing, and signals fire when
   * the market says so, not when you want to check your configuration. That
   * makes "is it actually working?" unanswerable at the moment you most
   * want to know — straight after setting it up — and the answer arrives
   * instead as a trade you never heard about.
   *
   * It runs BEFORE the database check, because a notifier can be wrong
   * while the database is fine, and deliberately does not scan: this
   * answers one question and writes nothing.
   *
   * It is behind the same authentication as the scan itself, so it cannot
   * be used by anyone else to make the bot post.
   */
  if (new URL(req.url, 'http://localhost').searchParams.get('test')) {
    const cfg = notifyConfig(process.env);
    if (!cfg.enabled) {
      return send(res, 200, {
        ok: false,
        test: true,
        enabled: false,
        errorMessage: 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not both set on this deployment.',
      });
    }
    const result = await notify(
      [`ichialgo test — the notifier is wired up and talking to this chat.`],
      process.env,
    );
    // The chat id is echoed because getting it wrong is the single most
    // likely cause of a silent notifier, and it is not a secret to whoever
    // already holds the scan token.
    return send(res, result.sent > 0 ? 200 : 502, { ...result, test: true, chatId: cfg.chatId });
  }

  if (!isConfigured()) {
    return send(res, 503, { error: 'NOT_CONFIGURED', errorMessage: 'DATABASE_URL is not set.' });
  }

  try {
    // `allowed.via` is the trigger's identity, recorded on the run row so
    // the two triggers this endpoint deliberately has can be told apart
    // afterwards. See db/migrations/0009_scan_source.sql.
    const summary = await runScan({ source: allowed.via });
    // A run where every pair failed is a failure, even though the route
    // itself worked — the trigger should be able to see that without parsing
    // the body, so it gets a 502.
    return send(res, summary.ok ? 200 : 502, { ...summary, authenticatedVia: allowed.via });
  } catch (err) {
    return send(res, 500, { error: 'SCAN_FAILED', errorMessage: err?.message || String(err) });
  }
}
