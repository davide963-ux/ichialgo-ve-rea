/**
 * Prices for the website when its own Twelve Data keys are spent.
 *
 *   scan (every 5 min) ─▶ price_snapshots ─┐
 *                                          ├─▶ here ─▶ a Twelve Data shaped body
 *   website keys spent ────────────────────┘
 *
 * The body has Twelve Data's own shape so the browser parses it with the
 * parser it already has, plus `delayed: true`, which makes the page say so.
 */
import { latestPrices } from './db.mjs';
import { isForexOpen, resample } from './strategy.bundle.mjs';

/**
 * What 300 stored candles can honestly draw, in seconds per bar.
 *
 * 1H is the page's default and is two 30M bars. 4H would leave 37 bars, too
 * few for the cloud, so it stays an error rather than a stub of a chart.
 */
const STORED = { '30M': 1800, '1H': 3600 };
const ASKED = { '30min': 1800, '1h': 3600 };

/**
 * Oldest copy worth showing while the market is open: three missed scans.
 * Past that the scanner itself is in trouble and an error is the honest answer.
 */
export const MAX_BACKUP_AGE_MS = 15 * 60_000;

const datetime = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

/** The body for `path`, or null when the last scan cannot answer it. */
export async function backupBody(path, env, { load = latestPrices, now = Date.now() } = {}) {
  const [endpoint, query = ''] = path.split('?');
  const params = new URLSearchParams(query);
  const symbols = (params.get('symbol') ?? '').split(',').filter(Boolean);
  if (symbols.length === 0) return null;
  const series = endpoint === '/time_series';

  const open = isForexOpen(now);
  const rows = (await load(symbols, { bars: series ? null : 1 }, env)).filter(
    (r) => r.candles.length > 0 && (!open || now - r.fetchedAt <= MAX_BACKUP_AGE_MS),
  );
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  // All or nothing: a board that is half live and half old is worse than either.
  if (!symbols.every((s) => bySymbol.has(s))) return null;

  if (series) {
    const row = bySymbol.get(symbols[0]);
    const have = STORED[row.timeframe];
    const want = ASKED[params.get('interval')];
    if (symbols.length !== 1 || !have || !want || want < have) return null;
    let bars = row.candles.map(([time, open, high, low, close]) => ({ time, open, high, low, close }));
    // The window may open mid-hour; that first bar would be half a bar.
    while (bars.length > 0 && bars[0].time % want !== 0) bars.shift();
    if (want > have) bars = resample(bars, want);
    const values = bars.slice(-(Number(params.get('outputsize')) || bars.length)).map((b) => ({
      datetime: datetime(b.time),
      open: String(b.open),
      high: String(b.high),
      low: String(b.low),
      close: String(b.close),
    }));
    // Newest first is Twelve Data's default.
    if (params.get('order')?.toLowerCase() !== 'asc') values.reverse();
    return { meta: { symbol: row.symbol, interval: params.get('interval') }, values, status: 'ok', delayed: true };
  }

  const quote = (symbol) => {
    const row = bySymbol.get(symbol);
    const at = Math.floor(row.fetchedAt / 1000);
    // No percent_change: Twelve Data measures it from a daily close these
    // candles do not contain, and a different number would look like a move.
    return { symbol, close: String(row.candles.at(-1)[4]), timestamp: at, last_quote_at: at, is_market_open: open, delayed: true };
  };
  return symbols.length === 1 ? quote(symbols[0]) : Object.fromEntries(symbols.map((s) => [s, quote(s)]));
}
