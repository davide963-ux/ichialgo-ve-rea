/**
 * Forex pair registry.
 * Add a pair here and it appears in the scanner, pair details and calculator.
 * Symbols are stored in canonical "BASE/QUOTE" form; each provider maps them
 * to its own format if it needs to.
 */
export interface PairConfig {
  symbol: string; // "EUR/USD"
  base: string; // "EUR"
  quote: string; // "USD"
  /** Decimal places the pair is quoted with (display precision). */
  digits: number;
}

export function makePair(symbol: string): PairConfig {
  const [base = '', quote = ''] = symbol.toUpperCase().split('/');
  return { symbol: `${base}/${quote}`, base, quote, digits: quote === 'JPY' ? 3 : 5 };
}

/**
 * PAIRS THAT HAVE BEEN DROPPED
 *
 * USD/CAD went on 2026-12-03 and USD/CHF on 2026-12-10, each for the same
 * reason: it was the only pair in the red while every other pair made money.
 * USD/CAD lost 60.3 pips over 11 closed trades and USD/CHF 58.8 over 11.
 * CHF/JPY took USD/CHF's place and was the first pair here with no USD leg —
 * nothing needed changing for it, because makePair reads the quote currency,
 * so it is quoted to three decimals and the calculator prices it through
 * USD/JPY.
 *
 * Both were kept resolvable after they were dropped, through a list of
 * former pairs, so /pair/USDCAD still rendered their history. On 2026-12-12
 * their rows were deleted from the signals table (migration 0016) and that
 * list went with them: every total on the site is a total over that table,
 * so two abandoned pairs were dragging the published figures down by 118.1
 * pips and making the admin session breakdown read as though certain HOURS
 * were bad when a third of the damage was pairs nobody trades any more.
 *
 * So there is no list of former pairs now, and there should not be one: a
 * pair that is dropped is dropped everywhere at once, and its slug 404s like
 * any other unknown pair. The one thing that must still work for a symbol
 * missing from this file is an OPEN TRADE on it — getPair falls back to
 * makePair, and the scanner looks at every symbol holding an open position
 * rather than only the ones it scans, which is what stops a pair being
 * delisted out from under a live trade.
 *
 * CHF/JPY went on 2026-12-27, up 4.7 pips over 30 trades. Unlike the first two
 * its rows were KEPT, on request: it is no longer scanned and has no page, and
 * its past trades stay in the history and in every total. Do not delete them.
 * GBP/JPY went on 2026-12-29 on the same terms, up 47.2 pips over 37 trades.
 */
export const MAJOR_PAIRS: PairConfig[] = [
  'EUR/USD',
  'GBP/USD',
  'AUD/USD',
  'NZD/USD',
  'USD/JPY',
  'AUD/JPY',
].map(makePair);

/**
 * GBP/JPY and AUD/JPY were added on 2026-12-12, taking the scanner from six
 * pairs to eight. Nothing needed changing for either: makePair reads the
 * quote currency, so both are quoted to three decimals with a 0.01 pip, and
 * the calculator prices a JPY cross through USD/JPY, which is scanned. Both
 * are served by Twelve Data under these exact symbols and by Yahoo as
 * GBPJPY=X and AUDJPY=X, which is the generic slug-plus-"=X" shape.
 *
 * WHAT THIS COSTS, SINCE IT IS THE REAL CONSTRAINT
 *
 * The scanner makes one request per pair per run against the Twelve Data
 * key pool: six free keys at 8 credits a minute and 800 a day each, so 48 a
 * minute and 4800 a day. Six pairs on the five-minute cron is about 1700
 * credits a day and six in any one minute — inside both, with the daily
 * figure at about a third. Another two pairs would still fit; a fourth pair
 * added without checking would not necessarily.
 *
 * WHAT TO WATCH
 *
 * Two of the six are yen: USD/JPY and AUD/JPY. One move in the
 * yen can put two positions on the same side at once, which the
 * one-trade-per-pair rule does nothing about — it caps exposure per pair,
 * not per currency. Worth watching in the session breakdown before adding
 * any more of them.
 */

/**
 * Extra pairs — append here to extend the scanner, e.g.
 *   ['EUR/GBP', 'EUR/JPY', 'GBP/JPY']
 * Crosses work in the calculator as long as a USD conversion pair is loaded.
 */
const EXTRA_SYMBOLS: string[] = [];

export const PAIRS: PairConfig[] = [...MAJOR_PAIRS, ...EXTRA_SYMBOLS.map(makePair)];

export const PAIR_MAP: ReadonlyMap<string, PairConfig> = new Map(PAIRS.map((p) => [p.symbol, p]));

export function getPair(symbol: string): PairConfig {
  return PAIR_MAP.get(symbol) ?? makePair(symbol);
}

/** True when the pair is scanned. Every registered pair is, now. */
export const isTraded = (symbol: string) => PAIRS.some((p) => p.symbol === symbol);

/** URL-safe slug: "EUR/USD" <-> "EURUSD" */
export const pairToSlug = (symbol: string) => symbol.replace('/', '');
export const slugToPair = (slug: string) =>
  PAIRS.find((p) => pairToSlug(p.symbol) === slug.toUpperCase())?.symbol;
