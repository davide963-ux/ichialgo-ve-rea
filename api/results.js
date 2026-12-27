/**
 * GET /api/results — the results image as a PNG.
 *
 *   /api/results?period=day&on=2026-12-01&format=square
 *
 * Public on purpose. Telegram fetches this URL itself when the bot posts a
 * photo, so a token would mean handing Telegram a secret and it would still
 * end up in the message's file reference. Everything drawn here is already
 * on the public history page; what is new is the arrangement, not the data.
 *
 * WHY TELEGRAM FETCHES IT RATHER THAN THE WEBHOOK SENDING BYTES
 * ─────────────────────────────────────────────────────────────
 * Rendering takes a moment, and a webhook that renders has to block on it:
 * this project has already learnt that a serverless instance freezes on
 * return, so there is no fire-and-forget. Handing Telegram a URL keeps the
 * webhook as quick as it is today and moves the slow part to a request that
 * is allowed to be slow — and leaves a link that can be pasted anywhere
 * else an image is wanted.
 */
import { PERIOD_TITLE, buildPeriod, periodLabel, periodRange, SIZES } from '../server/strategy.bundle.mjs';
import { isConfigured, periodRows } from '../server/db.mjs';
import { renderResultsPng } from '../server/resultsRender.mjs';

export const config = { api: { bodyParser: false } };

function fail(res, status, message) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ error: message }));
}

/**
 * The anchor for a `YYYY-MM-DD`, as midday UTC.
 *
 * Midday rather than midnight so that no amount of rounding can land the
 * anchor in the day before or after. The window itself is still cut at
 * midnight by periodRange; this only has to name the right day.
 *
 * Returns null for anything that is not a real date, INCLUDING shapes
 * Date.parse would cheerfully accept ('2026-13-45' rolls over into the next
 * year). An image quietly reporting a different day than the one asked for
 * is worse than an error.
 */
export function anchorFor(on) {
  if (on === undefined || on === null || on === '') return Date.now();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(on).trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = Date.UTC(y, mo - 1, d, 12, 0, 0);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return at;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return fail(res, 405, 'GET only.');

  const url = new URL(req.url, 'http://localhost');
  const period = url.searchParams.get('period') ?? 'day';
  if (!Object.hasOwn(PERIOD_TITLE, period)) return fail(res, 400, "period must be 'day', 'week' or 'month'.");

  const format = url.searchParams.get('format') ?? 'square';
  if (!(format in SIZES)) return fail(res, 400, `format must be one of ${Object.keys(SIZES).join(', ')}.`);

  const anchor = anchorFor(url.searchParams.get('on'));
  if (anchor === null) return fail(res, 400, 'on must be a real date as YYYY-MM-DD.');

  const symbol = url.searchParams.get('symbol');

  if (!isConfigured()) return fail(res, 503, 'DATABASE_URL is not set.');

  try {
    const { from, to } = periodRange(period, anchor);
    const rows = await periodRows(from, to, process.env);
    const result = buildPeriod(rows, { period, symbol, anchor });

    const png = await renderResultsPng({
      title: symbol ?? 'All pairs',
      period: periodLabel(period, anchor),
      kicker: `${PERIOD_TITLE[period]} RESULTS`,
      format,
      points: result.points,
      byPair: result.byPair,
      totalPips: result.totalPips,
      trades: result.trades,
      wins: result.wins,
    });

    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', String(png.length));
    /**
     * A finished day never changes, so it is cached hard; today's is still
     * moving and is cached for a minute. Telegram caches by URL on its own
     * side too, which is why the date belongs in the query string rather
     * than being implied by "now".
     */
    /**
     * A period that has ended never changes and is cached hard; one still
     * running is cached briefly. `to` comes from periodRange, so a week
     * anchored mid-week is correctly still open — the old line used a flat
     * 24 hours for both and called a running week finished.
     *
     * The URL carries a `v` fingerprint of the figures when the bot builds
     * it, which is what actually defeats Telegram's own cache; this header
     * only governs ordinary HTTP callers.
     */
    const over = to < Date.now() / 1000;
    res.setHeader('Cache-Control', over ? 'public, max-age=86400' : 'public, max-age=60');
    res.end(png);
  } catch (err) {
    console.error('/api/results failed', err);
    return fail(res, 500, 'Could not draw the image.');
  }
}
