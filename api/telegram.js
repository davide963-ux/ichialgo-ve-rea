/**
 * POST /api/telegram — the bot's webhook.
 *
 * Telegram pushes every update here. Long polling would need a process that
 * stays alive, which a serverless deployment does not have.
 *
 * WHY THIS IS SAFE TO LEAVE PUBLIC
 * ───────────────────────────────
 * It has to be: Telegram will not send a bearer token. What it WILL send is
 * a header carrying the secret given to setWebhook, so that is what is
 * checked — `TELEGRAM_WEBHOOK_SECRET`, compared in constant time. Without
 * it anyone who found this URL could feed the bot fabricated updates and
 * make it post whatever they liked into the group.
 *
 * Closed by default: with no secret configured every request is refused.
 *
 * WHY IT ALWAYS ANSWERS 200
 * ─────────────────────────
 * Telegram retries an update it does not get a prompt success for. A 500
 * here would mean the same reply posted twice, so a failure that has
 * already been reported in the chat — or an update that is not for us — is
 * still acknowledged. The one exception is a request that fails the secret
 * check, which is refused outright and never looked at.
 *
 * A STATIC file, not a [...path] folder: this route has no path segment
 * after the prefix, and a catch-all requires at least one.
 */
import { isConfigured } from '../server/db.mjs';
import { secretsMatch } from '../server/scanAuth.mjs';
import { handleUpdate } from '../server/telegramBot.mjs';

export const config = { api: { bodyParser: false } };

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/** Read the body ourselves; bodyParser is off across this project's routes. */
async function readJson(req, limitBytes = 64 * 1024) {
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

  const expected = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const offered = String(req.headers['x-telegram-bot-api-secret-token'] ?? '');
  if (!expected || !offered || !secretsMatch(offered, expected)) {
    console.warn('/api/telegram refused');
    return send(res, 401, { error: 'UNAUTHORIZED' });
  }

  if (!isConfigured()) return send(res, 200, { ok: true, skipped: 'no database' });

  try {
    const update = await readJson(req);
    const out = await handleUpdate(update, { env: process.env });
    return send(res, 200, { ok: true, ...out });
  } catch (err) {
    // Acknowledged anyway: see the note above on retries.
    console.error('/api/telegram failed', err);
    return send(res, 200, { ok: false, errorMessage: err?.message || String(err) });
  }
}
