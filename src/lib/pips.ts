/** Pip size: 0.01 for JPY-quoted pairs, 0.0001 for everything else. */
export function pipSize(symbol: string): number {
  return symbol.toUpperCase().endsWith('/JPY') ? 0.01 : 0.0001;
}

export function toPips(symbol: string, priceDistance: number): number {
  return priceDistance / pipSize(symbol);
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
