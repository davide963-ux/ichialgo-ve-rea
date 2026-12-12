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
 * CHF/JPY took USD/CHF's place and is the first pair here with no USD leg —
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
 */
export const MAJOR_PAIRS: PairConfig[] = [
  'EUR/USD',
  'GBP/USD',
  'USD/JPY',
  'CHF/JPY',
  'AUD/USD',
  'NZD/USD',
].map(makePair);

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
