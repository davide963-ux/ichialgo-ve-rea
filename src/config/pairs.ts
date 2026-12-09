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
 * USD/CAD was dropped on 2026-12-03. It was the only pair in the red —
 * -60.3 pips over 11 closed trades, 3 won and 8 lost — while every other
 * pair was in profit. It was also the most-traded of the seven, so it was
 * costing the most to find that out.
 *
 * Removing it here takes it out of the scanner, the pair pages and the
 * calculator. It does NOT erase its history: /pair/USDCAD and the history
 * table still read those rows, because getPair falls back to makePair for
 * a symbol that is no longer registered. An open USD/CAD trade also still
 * resolves — the scanner looks at every symbol holding an open trade, not
 * just the ones it scans, which is what stops a delisted pair leaving a
 * position open for ever.
 */
/**
 * USD/CHF was dropped on 2026-12-10 and CHF/JPY put in its place. Measured
 * on everything the database held:
 *
 *   pair      closed   W   L     pips       R
 *   USD/CHF       11   3   8    -58.8   -3.00
 *   EUR/USD       12   2   3    +15.2   +1.64
 *   GBP/USD       13   3   4    +28.4   +0.19
 *   AUD/USD       11   6   5    +53.9   +3.99
 *   NZD/USD        8   3   3    +65.6   +2.11
 *   USD/JPY       17   9   3   +173.6  +15.14
 *
 * It was the only pair left in the red once USD/CAD had gone, and it lost
 * on eight of eleven. USD/JPY was by a distance the best, which is the
 * reason the replacement is a yen cross rather than another dollar pair.
 *
 * CHF/JPY is the first pair here with no USD leg. Nothing needed changing
 * for it: makePair reads the quote currency, so it is quoted to three
 * decimals and its pip is 0.01, and the calculator prices a cross through
 * USD/JPY, which is still scanned. Twelve Data serves it under the same
 * "CHF/JPY" symbol and Yahoo as CHFJPY=X.
 *
 * As with USD/CAD, removing USD/CHF does NOT erase its history: getPair
 * falls back to makePair for a symbol no longer registered, so /pair/USDCHF
 * and the history table still read those rows. An open USD/CHF trade also
 * still resolves, because the scanner looks at every symbol holding an open
 * trade rather than only the ones it scans.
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

/**
 * Pairs the scanner has STOPPED trading, whose history the site still serves.
 *
 * They are deliberately not in PAIRS: nothing scans them, they are off the
 * dashboard, out of the calculator and have no SEO page. But their trades are
 * in the database for good, and a link to /pair/USDCAD that answers "not in
 * the pair list" makes a page of real results unreachable — which is exactly
 * what happened when USD/CAD was dropped and went unnoticed until USD/CHF
 * followed it.
 *
 * Being listed here only means: the slug resolves and the history renders.
 */
export const RETIRED_PAIRS: PairConfig[] = ['USD/CAD', 'USD/CHF'].map(makePair);

/** Everything the site can describe, traded or not. */
const KNOWN_PAIRS: PairConfig[] = [...PAIRS, ...RETIRED_PAIRS];

export const PAIR_MAP: ReadonlyMap<string, PairConfig> = new Map(KNOWN_PAIRS.map((p) => [p.symbol, p]));

export function getPair(symbol: string): PairConfig {
  return PAIR_MAP.get(symbol) ?? makePair(symbol);
}

/** True when the pair is still scanned, as opposed to only remembered. */
export const isTraded = (symbol: string) => PAIRS.some((p) => p.symbol === symbol);

/** URL-safe slug: "EUR/USD" <-> "EURUSD" */
export const pairToSlug = (symbol: string) => symbol.replace('/', '');
export const slugToPair = (slug: string) =>
  KNOWN_PAIRS.find((p) => pairToSlug(p.symbol) === slug.toUpperCase())?.symbol;
