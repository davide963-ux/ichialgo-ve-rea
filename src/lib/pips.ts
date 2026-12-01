/** Pip size: 0.01 for JPY-quoted pairs, 0.0001 for everything else. */
export function pipSize(symbol: string): number {
  return symbol.toUpperCase().endsWith('/JPY') ? 0.01 : 0.0001;
}

export function toPips(symbol: string, priceDistance: number): number {
  return priceDistance / pipSize(symbol);
}

/**
 * Just the signed number: "+19.1", "−22.9".
 *
 * For dense rows where the column is already understood to be pips and the
 * word would push the line into a wrap.
 */
export function pipsFigure(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '\u2212' : '';
  return `${sign}${Math.abs(v).toFixed(digits)}`;
}

/**
 * A pip figure with its sign and its unit: "+19.1 pips", "−22.9 pips".
 *
 * A real minus sign, not a hyphen, because these are read at a glance on a
 * phone. The sign is explicit on gains too: a bare "19.1" beside a stop
 * level reads like a loss as readily as a profit.
 */
export function signedPips(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '\u2212' : '';
  return `${sign}${Math.abs(v).toFixed(digits)} pips`;
}

/**
 * Net pips from the levels recorded, less the cost of doing the trade.
 *
 * Lives here rather than in the strategy because it is arithmetic about a
 * pair's pip size, and because the backtest engine it used to sit in has
 * been removed. The scanner and the manual close are its only callers.
 *
 * `costPrice` is in price units, so it is subtracted BEFORE the pip division —
 * a 1-pip spread on EUR/USD and on USD/JPY is a different price distance, and
 * dividing first would charge the wrong amount on one of them.
 *
 * Returns null when the levels are unusable (a zero or non-finite stop
 * distance), which is the same thing `ticketLevels` guards against upstream.
 */
export function pipsOf(
  symbol: string,
  direction: 'LONG' | 'SHORT',
  entry: number,
  stop: number,
  exitPrice: number,
  costPrice = 0,
): number | null {
  const risk = Math.abs(entry - stop);
  if (!Number.isFinite(risk) || risk === 0) return null;
  const move = direction === 'LONG' ? exitPrice - entry : entry - exitPrice;
  if (!Number.isFinite(move)) return null;
  return (move - costPrice) / pipSize(symbol);
}

/**
 * Where an open trade stands right now, in pips.
 *
 * Signed by direction: a short is in profit when price is BELOW its entry,
 * so the subtraction cannot be shared with a long's.
 *
 * This is an unrealised mark, not money. It is the distance from the entry
 * to the current mid price for the part of the position still in the
 * market, and it moves every tick — which is exactly why it is shown next
 * to the banked figure rather than added to it. One is money out, the
 * other is a number that can still go away.
 *
 * Null when any input is missing, so a blank renders instead of a NaN.
 */
export function openPips(
  symbol: string,
  direction: 'LONG' | 'SHORT',
  entry: number | null | undefined,
  price: number | null | undefined,
): number | null {
  if (entry === null || entry === undefined || !Number.isFinite(entry)) return null;
  if (price === null || price === undefined || !Number.isFinite(price)) return null;
  return toPips(symbol, direction === 'LONG' ? price - entry : entry - price);
}
