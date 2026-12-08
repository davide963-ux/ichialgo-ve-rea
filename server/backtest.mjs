/**
 * Replay the strategy over real history, for the admin only.
 *
 * WHY THIS IS NOT THE ENGINE THAT WAS DELETED
 * ───────────────────────────────────────────
 * The old backtest was a SECOND IMPLEMENTATION of the strategy. It needed
 * parity tests to stop it drifting from the scanner, and when the two
 * disagreed there was no way to say which one was the system. That is why
 * it went (78defb3), and the lesson is the whole design of this file:
 *
 *   there is no strategy code here.
 *
 * It calls `analyseIchimoku` — the detector the scanner calls — and
 * `resolveOpenTrade` — the resolver the scanner calls — over candles from
 * `fetchFromTwelveData`, the fetcher the scanner calls. What it adds is
 * arithmetic over the results. If the rules change, this changes with them,
 * because it does not know what they are.
 *
 * WHAT MAKES THE NUMBERS COMPARABLE TO THE LIVE RECORD
 * ────────────────────────────────────────────────────
 * One trade per pair at a time is the DETECTOR's rule, not something added
 * here: `analyseIchimoku` goes quiet from a signal until its stop or target,
 * so what comes back is already non-overlapping — the same stream the
 * scanner records. A backtest that counted every setup in the window would
 * report several times the trades the live system would ever take.
 *
 * THE WARM-UP IS NOT PART OF THE RESULT
 * ─────────────────────────────────────
 * Senkou B is a 52-bar midpoint plotted 26 bars ahead, so the first ~78 bars
 * of any series have no cloud and the detector cannot trade them. Candles
 * are fetched well before the reported window and the extra bars are used
 * for warm-up only: a trade is counted when its ENTRY falls inside the
 * window, so the cloud at the start of the window is as real as the cloud
 * in the middle of it.
 */
import { ICHIMOKU, PAIRS, analyseIchimoku } from './strategy.bundle.mjs';
import { fetchFromTwelveData, resolveOpenTrade, scannerConfig, signalRow } from './scanner.mjs';

/** How much history the panel reports on. */
export const WINDOW_DAYS = 60;

/**
 * WHAT THESE NUMBERS ARE, AND WHAT THEY ARE NOT
 *
 * `resultPips` credits a trade with the distance from entry to the FURTHEST
 * level it reached, at FULL SIZE. That is the right way to score a signal —
 * price went that far in its favour — and it is not what an account
 * collects, because scaling out in thirds means only a third was ever at
 * the last target. On real stored history the gap was +218 pips by this
 * convention against +41 by the fills.
 *
 * So the R here is signal-scoring R, and it reads several times better than
 * an account would. It is the right unit for COMPARING the two entries
 * against each other, which is what the panel is for, and the wrong one for
 * predicting a return. The panel says so on screen; see lib/simulator.ts
 * for the fills.
 *
 * One live gate is not modelled: the scanner drops a signal whose bar is
 * more than SCAN_MAX_SIGNAL_AGE_BARS old, which only fires when the scanner
 * itself was down. A backtest assumes it was always running.
 */

/**
 * Bars fetched per pair.
 *
 * 60 days of 30M is about 2,100 bars once weekends are out, and the rest is
 * warm-up for the cloud plus slack for a quiet week. Twelve Data caps a
 * series at 5,000 and tdSeriesQuery clamps to it, so this cannot ask for
 * more than one request can carry.
 */
export const FETCH_BARS = 3200;

const SECONDS = { '30M': 1800, '1H': 3600, '4H': 14_400, '1D': 86_400 };

/** An empty tally, so every branch returns the same shape. */
const tally = () => ({ trades: 0, wins: 0, losses: 0, scratches: 0, pips: 0, r: 0 });

/**
 * Add one resolved trade to a tally.
 *
 * R rather than pips is the figure to read: a pip is worth a position, and
 * position size is inverse to the stop, so trades with different stops
 * cannot be added up in pips. Both are kept because pips is what the site
 * and the group already quote.
 */
function add(t, outcome, stopPips) {
  t.trades += 1;
  const pips = Number(outcome.resultPips);
  if (Number.isFinite(pips)) {
    t.pips += pips;
    if (Number.isFinite(stopPips) && stopPips > 0) t.r += pips / stopPips;
  }
  const result = String(outcome.result);
  if (result.startsWith('tp')) t.wins += 1;
  else if (result === 'sl') t.losses += 1;
  else t.scratches += 1; // be, expired: happened, decided nothing
  return t;
}

const round = (t) => ({
  ...t,
  pips: Math.round(t.pips * 10) / 10,
  r: Math.round(t.r * 100) / 100,
  winRate: t.trades > 0 ? Math.round((t.wins / t.trades) * 100) : 0,
});

/**
 * Run the strategy over the last WINDOW_DAYS, with the given entries on.
 *
 * `entries` is the same shape the live switches use, so "breakout only" here
 * means exactly what "breakout only" means in production — the flag is read
 * by the detector, not by a filter over its output. That distinction matters:
 * a disabled entry that still ARMED would occupy the pair and suppress the
 * other one, so filtering afterwards would measure neither.
 */
export async function runBacktest({ entries, env = process.env, now = Date.now(), deps = {} } = {}) {
  const cfg = (deps.scannerConfig ?? scannerConfig)(env);
  const fetchBars = deps.fetchBars ?? ((symbol) => fetchFromTwelveData(symbol, cfg.timeframe, cfg.td, undefined, FETCH_BARS));
  const detect = deps.analyseIchimoku ?? analyseIchimoku;
  const resolve = deps.resolveOpenTrade ?? resolveOpenTrade;

  const barSeconds = SECONDS[cfg.timeframe] ?? 1800;
  const nowSeconds = Math.floor(now / 1000);
  const windowFrom = nowSeconds - WINDOW_DAYS * 86_400;

  const overall = tally();
  const byEntry = { breakout: tally(), pullback: tally() };
  const byPair = {};
  const errors = [];
  let open = 0;
  let from = null;

  for (const pair of PAIRS) {
    const symbol = pair.symbol;
    let candles;
    try {
      candles = await fetchBars(symbol);
    } catch (err) {
      errors.push(`${symbol}: ${String(err?.message || err).slice(0, 120)}`);
      continue;
    }
    if (!Array.isArray(candles) || candles.length === 0) {
      errors.push(`${symbol}: no candles`);
      continue;
    }

    const { signals, reason } = detect(
      candles,
      symbol,
      cfg.timeframe,
      // tradeFrom 'none': the live cutoff exists to keep the stored history
      // starting on a known Monday, and applying it here would silently
      // shorten the window to whatever is left after it.
      { ...ICHIMOKU, tradeFrom: 'none', entries },
      now,
    );
    if (reason === 'not-enough-bars') {
      errors.push(`${symbol}: only ${candles.length} candles, not enough for the cloud`);
      continue;
    }

    const pairTally = tally();
    for (const s of signals) {
      // Warm-up bars are history, not results.
      if (s.barTime < windowFrom) continue;
      // A bar that has not closed cannot have been traded.
      if (s.barTime + barSeconds > nowSeconds) continue;

      const row = signalRow(s, now);
      if (!row) continue;
      if (from === null || row.bar_time < from) from = row.bar_time;

      const outcome = resolve(row, candles);
      // Still running at the end of the window: a real position with no
      // result yet. Counted separately rather than scored as a scratch,
      // which would report an unfinished trade as a decided one.
      if (!outcome || !outcome.done) {
        open += 1;
        continue;
      }

      /**
       * The risk in pips comes off the row rather than being recomputed:
       * signalRow already derives it, and a second derivation here is a
       * second place to get the JPY pip size wrong.
       */
      const stopPips = Number(row.stop_pips);
      add(pairTally, outcome, stopPips);
      add(overall, outcome, stopPips);
      const kind = row.entry_type === 'pullback' ? 'pullback' : 'breakout';
      add(byEntry[kind], outcome, stopPips);
    }
    if (pairTally.trades > 0 || !errors.some((e) => e.startsWith(symbol))) {
      byPair[symbol] = round(pairTally);
    }
  }

  return {
    ok: errors.length < PAIRS.length,
    entries,
    timeframe: cfg.timeframe,
    windowDays: WINDOW_DAYS,
    from,
    to: nowSeconds,
    open,
    overall: round(overall),
    byEntry: { breakout: round(byEntry.breakout), pullback: round(byEntry.pullback) },
    byPair,
    errors,
  };
}
