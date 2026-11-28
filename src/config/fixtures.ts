/**
 * The checked-in market fixtures, and which pairs they cover.
 *
 * WHY FIXTURES AND NOT LIVE CANDLES
 * ─────────────────────────────────
 * The provider serves ~300 bars per request. Three hundred bars is a few
 * dozen trades: a sample too small for its own confidence interval to mean
 * anything, and small samples are precisely how this project talked itself
 * into a strategy that did not work. `fixtures/market/` is 5000 real OANDA
 * hourly bars per pair, checked in, identical on every machine and every
 * run — so two people comparing numbers are comparing the same thing.
 *
 * The CSVs are ~1.2 MB and are loaded with a DYNAMIC import, so Vite emits
 * them as separate chunks rather than putting them in the main bundle. With
 * the backtest page gone nothing in the APP imports this module at all, so
 * those chunks are no longer built either — the fixtures are now test and
 * measurement material, which is what they always were in substance.
 */
import { PAIRS } from './pairs';

/**
 * Every pair with a checked-in fixture, and how to fetch it.
 *
 * This is the set of candles that EXIST, not the set the backtest runs. The
 * two are different, and conflating them once put a pair in the results that
 * the scanner does not trade: these CSVs were downloaded for an earlier
 * strategy and nobody kept them in step with config/pairs.ts afterwards.
 * They are the same set today, and UNUSED_FIXTURES below exists to say so
 * out loud if they ever diverge again.
 */
const FIXTURES: Record<string, () => Promise<{ default: string }>> = {
  'EUR/USD': () => import('../../fixtures/market/EURUSD_1H.csv?raw'),
  'GBP/USD': () => import('../../fixtures/market/GBPUSD_1H.csv?raw'),
  'USD/JPY': () => import('../../fixtures/market/USDJPY_1H.csv?raw'),
  'AUD/USD': () => import('../../fixtures/market/AUDUSD_1H.csv?raw'),
  'USD/CAD': () => import('../../fixtures/market/USDCAD_1H.csv?raw'),
};

/**
 * What the backtest actually runs: pairs the scanner trades AND for which
 * candles exist. Derived from PAIRS rather than listed, so the backtest can
 * never again report a pair the live system does not trade — add one to
 * config/pairs.ts and it appears here by itself, drop one and it leaves.
 */
export const FIXTURE_PAIRS = PAIRS.filter((p) => p.symbol in FIXTURES).map((p) => ({
  symbol: p.symbol,
  load: FIXTURES[p.symbol]!,
}));

/**
 * Pairs the scanner trades that have NO fixture, so the backtest says nothing
 * about them. Reported on the page: an untested pair that is being traded is
 * exactly the thing a reader should be told, not something to leave implicit.
 */
export const UNTESTED_PAIRS: string[] = PAIRS.filter((p) => !(p.symbol in FIXTURES)).map((p) => p.symbol);

/** Fixtures that exist but are not traded — kept on disk, excluded from results. */
export const UNUSED_FIXTURES: string[] = Object.keys(FIXTURES).filter(
  (symbol) => !PAIRS.some((p) => p.symbol === symbol),
);

/**
 * Bars in each checked-in fixture. Every CSV is the same length by
 * construction — they were pulled in one go — and the page multiplies this by
 * the pair count rather than quoting a total, so deleting a fixture cannot
 * leave the figure wrong.
 */
export const BARS_PER_FIXTURE = 5000;

export type FixtureSymbol = string;
