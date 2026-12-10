/**
 * GET /api/signals — the stored signal history, for the history page.
 *
 *   ?limit=200          how many rows, capped at 1000
 *   ?symbol=EUR/USD     one pair, or omit for all
 *   ?stats=1            per-pair totals instead of rows
 *   ?open=1             the trades still running, plus the scanner heartbeat
 *   ?open=1&since=EPOCH how many signals were recorded since that second
 *
 * Read-only and unauthenticated, like the rest of the app's data routes: it
 * serves this project's own observations about public price data, and the
 * write path is the one behind a token.
 *
 * When no database is configured this returns an empty history with
 * `configured: false` rather than an error, so the page can say "no history
 * yet" instead of showing a failure for a feature that simply is not set up.
 */
import { countSignalsSince, getSetting, isConfigured, lastRun, openTrades, recentSignals, signalStats } from '../server/db.mjs';
import { FREEZES_KEY, readFreezes } from '../server/settings.mjs';

export const config = { api: { bodyParser: false } };

function send(res, status, body, cacheSeconds = 0) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    cacheSeconds > 0 ? `public, max-age=${cacheSeconds}, stale-while-revalidate=60` : 'no-store',
  );
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return send(res, 405, { error: 'METHOD_NOT_ALLOWED', errorMessage: 'GET only.' });
  }
  if (!isConfigured()) {
    return send(res, 200, { configured: false, signals: [], stats: [], open: [] });
  }

  const url = new URL(req.url, 'http://localhost');
  const symbol = url.searchParams.get('symbol');
  const limit = url.searchParams.get('limit');

  try {
    /**
     * The header card asks for this on every page, so it is its own query
     * rather than "fetch 200 rows and filter". One trade per pair caps it at
     * one row per scanned pair — a handful — and the response is small
     * enough to poll without thinking about it.
     */
    if (url.searchParams.get('open')) {
      /**
       * The run log rides along with the open trades, in the same response,
       * because the card needs both to say anything honest. "Nothing is
       * running" and "nothing has been LOOKED for since Tuesday" render
       * identically from the trades alone, and the second one is the failure
       * that matters — a dead trigger is indistinguishable from a quiet
       * market unless the heartbeat is on screen beside the count.
       *
       * Two queries per poll instead of one, both trivial and both behind
       * the same 15s cache. Asking for them separately would mean a second
       * poll on every page for a value that changes at the same moment.
       */
      /**
       * `since` is the caller's own local midnight, in seconds. The server
       * does not assume what "today" means to whoever is reading — a UTC
       * guess labelled "today" on a dashboard is the kind of small lie that
       * makes a number untrustworthy for everyone outside that zone.
       */
      const sinceRaw = Number(url.searchParams.get('since'));
      const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : null;

      const [open, run, recordedSince, freezeRow] = await Promise.all([
        openTrades(),
        lastRun(),
        since === null ? Promise.resolve(null) : countSignalsSince(since),
        getSetting(FREEZES_KEY).catch(() => null),
      ]);
      /**
       * The freeze windows, so the page can say the scanner is paused and
       * why rather than looking broken.
       *
       * Only the ones still to come or running: a window that has ended is
       * operator housekeeping, not news, and showing it would turn the
       * banner into a log. Capped, because it is rendered on a public page
       * and the note is free text somebody typed.
       */
      const nowSeconds = Math.floor(Date.now() / 1000);
      const freezes = readFreezes(freezeRow)
        .filter((w) => w.end > nowSeconds)
        .slice(0, 6)
        .map((w) => ({ start: w.start, end: w.end, ...(w.note ? { note: w.note } : {}) }));
      return send(res, 200, { configured: true, open, lastScan: run, recordedSince, freezes }, 15);
    }
    if (url.searchParams.get('stats')) {
      return send(res, 200, { configured: true, stats: await signalStats() }, 30);
    }
    // 30s: a new bar closes every 30 minutes at the fastest, so this is
    // fresh enough while keeping a reload off the database.
    const signals = await recentSignals({ limit: limit ?? 200, symbol: symbol || null });
    return send(res, 200, { configured: true, signals }, 30);
  } catch (err) {
    return send(res, 502, { error: 'DB_ERROR', errorMessage: err?.message || String(err) });
  }
}
