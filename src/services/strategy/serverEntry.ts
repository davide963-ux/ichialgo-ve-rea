/**
 * The strategy, packaged for the server.
 *
 * WHY THIS FILE EXISTS
 * ────────────────────
 * The scanner runs in a Vercel function, which is plain JavaScript; the
 * strategy is TypeScript under src/ and is written for the browser. The
 * tempting shortcut is to re-implement the rules in .mjs next to the route.
 * This project has already been burnt by exactly that: an earlier design had
 * a server-side scanner writing its opinion to Postgres while the page
 * computed another, and the two could disagree with nothing to say which was
 * right.
 *
 * So there is no second implementation. `scripts/bundle-strategy.mjs` runs
 * esbuild over THIS file and emits `server/strategy.bundle.mjs`, which the
 * scanner imports. The server and the browser execute the same functions,
 * compiled from the same source, in the same build.
 *
 *   src/services/strategy/*.ts
 *            │
 *            ├── vite build ─────▶ dist/   (the browser)
 *            └── esbuild ────────▶ server/strategy.bundle.mjs  (the scanner)
 *
 * Nothing here may import a browser-only module. Everything re-exported below
 * is pure computation over candles — no fetch, no stores, no DOM — which is
 * what lets one bundle serve both sides.
 */
export { analyseIchimoku, minBars, STRATEGY } from './ichimokuSystem';
export { futureCloudZone, zoneStrength } from './cloudZones';
export { ticketLevels } from './tradePlan';
// The live resolver walks bars itself, so it needs the same exit primitive
// the detector and the backtest use — one rule, three callers.
export { openExit, resolveBar, stepExit } from './signalTicket';
export type { ExitRules, ExitState } from './signalTicket';
export { pipSize, pipsOf, toPips } from '../../lib/pips';
/**
 * The period windowing and totals, shared with the admin results image.
 *
 * The bot and the image must not disagree about what "today" covers or how
 * a trade is counted, so there is one implementation and both import it —
 * the same reason the detector is bundled rather than reimplemented here.
 */
export { PERIOD_TITLE, buildPeriod, periodLabel, periodRange, localMidnight } from '../../lib/resultsPeriod';
export type { Period, PeriodResult } from '../../lib/resultsPeriod';
/**
 * The results image, shared with the Telegram bot.
 *
 * `paintResults` draws against any 2D context, so the server renders the
 * SAME image the admin page previews rather than a second drawing that
 * happens to look similar. FontBook is the one thing the two renderers
 * disagree about — see resultsImage.ts.
 */
export { paintResults, SIZES, UI_WEIGHTS, NUM_WEIGHTS, BROWSER_FONTS, LOGO_SRC } from '../../lib/resultsImage';
export type { FontBook, ImageFormat, ImageSpec, LogoArt, PaintOptions } from '../../lib/resultsImage';
/**
 * Market hours, shared with the scanner.
 *
 * The dashboard already had this, to keep the staleness warning quiet at
 * the weekend. The scanner needs the same answer to the same question, and
 * two implementations of "is the market open" would eventually disagree
 * about Friday evening - at which point one of them is warning about a
 * scanner that is correctly idle, or a scan is burning credits into a shut
 * market.
 */
export { isForexOpen } from '../../lib/scanHealth';
export { PAIRS, getPair } from '../../config/pairs';
export { ICHIMOKU } from '../../config/ichimokuStrategy';
export type { EntryType, IchimokuConfig } from '../../config/ichimokuStrategy';
export { STRATEGY_CONFIG } from '../../config/strategy';
export { TIMEFRAME_SECONDS } from '../../config/timeframes';
// Candle plumbing: the scanner talks to Yahoo directly rather than through
// this app's proxy, but must agree with the browser about what a bar is.
export { yahooQuery, parseYahooChart, toYahooSymbol, resample, rangeFor } from '../marketData/providers/yahooCandles';
export { tdSeriesQuery, parseTdSeries } from '../marketData/providers/twelveDataSeries';
export type { Timeframe } from '../../config/timeframes';
export type { Direction, IchimokuLevel, IchimokuSignal, SignalCheck, StrategyId } from './types';
