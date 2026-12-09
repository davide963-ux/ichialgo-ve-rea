/**
 * The pair registry: what is scanned, what is only remembered.
 */
import { describe, expect, it } from 'vitest';
import { PAIRS, RETIRED_PAIRS, getPair, isTraded, pairToSlug, slugToPair } from './pairs';

/**
 * Dropping a pair must not take its results off the site.
 *
 * USD/CAD went first and nobody noticed that /pair/USDCAD had started
 * answering "not in the pair list" — a page of real, closed trades made
 * unreachable by a one-line config change. RETIRED_PAIRS is what stops that
 * happening again.
 */
describe('pairs the scanner has stopped trading', () => {
  it('keeps them out of the scanner', () => {
    const scanned = PAIRS.map((p) => p.symbol);
    for (const { symbol } of RETIRED_PAIRS) {
      expect(scanned, `${symbol} is retired but still scanned`).not.toContain(symbol);
    }
  });

  it('still resolves their slugs, so their history stays reachable', () => {
    expect(slugToPair('USDCHF')).toBe('USD/CHF');
    expect(slugToPair('USDCAD')).toBe('USD/CAD');
  });

  it('still describes them correctly', () => {
    expect(getPair('USD/CHF')).toMatchObject({ base: 'USD', quote: 'CHF', digits: 5 });
  });

  it('says which pairs are actually traded', () => {
    expect(isTraded('USD/CHF')).toBe(false);
    expect(isTraded('EUR/USD')).toBe(true);
  });

  /** A slug that was never a pair is still unknown. */
  it('does not resolve an invented slug', () => {
    expect(slugToPair('XXXYYY')).toBeUndefined();
  });

  it('round-trips every known slug', () => {
    for (const p of [...PAIRS, ...RETIRED_PAIRS]) {
      expect(slugToPair(pairToSlug(p.symbol))).toBe(p.symbol);
    }
  });
});

describe('CHF/JPY, the first pair with no USD leg', () => {
  it('is scanned', () => {
    expect(PAIRS.map((p) => p.symbol)).toContain('CHF/JPY');
  });

  /** A yen quote means three decimals and a 0.01 pip — derived, not listed. */
  it('is quoted like a yen pair', () => {
    expect(getPair('CHF/JPY')).toMatchObject({ base: 'CHF', quote: 'JPY', digits: 3 });
  });

  it('replaced USD/CHF rather than being added alongside it', () => {
    const scanned = PAIRS.map((p) => p.symbol);
    expect(scanned).not.toContain('USD/CHF');
    expect(scanned).toHaveLength(6);
  });
});
