/**
 * The pair registry: what is scanned, and what a dropped pair must do.
 */
import { describe, expect, it } from 'vitest';
import { PAIRS, getPair, isTraded, pairToSlug, slugToPair } from './pairs';

/**
 * A pair that has been dropped is gone from everywhere at once.
 *
 * There used to be a RETIRED_PAIRS list that kept USD/CAD and USD/CHF
 * resolvable after they were delisted, so their history pages still
 * rendered. Migration 0016 deleted their rows and the list went with them:
 * the pages had nothing left to show, and every published total was being
 * dragged down by two pairs nobody trades.
 *
 * What must NOT break is a pair delisted while it still holds an open
 * trade. That does not depend on the registry at all — getPair falls back
 * to makePair, and the scanner resolves every symbol with an open position
 * rather than only the ones it scans.
 */
describe('a pair that has been dropped', () => {
  const dropped = ['USD/CAD', 'USD/CHF'];

  it('is out of the scanner', () => {
    const scanned = PAIRS.map((p) => p.symbol);
    for (const symbol of dropped) {
      expect(scanned, `${symbol} was dropped but is still scanned`).not.toContain(symbol);
    }
  });

  it('no longer resolves its slug, so the page 404s instead of rendering empty', () => {
    expect(slugToPair('USDCHF')).toBeUndefined();
    expect(slugToPair('USDCAD')).toBeUndefined();
  });

  it('is still DESCRIBED correctly, which is what resolves an open trade on it', () => {
    // getPair falls back to makePair for anything not registered, so a
    // position left open on a delisted pair can still be priced and closed.
    expect(getPair('USD/CHF')).toMatchObject({ base: 'USD', quote: 'CHF', digits: 5 });
    expect(getPair('USD/CAD')).toMatchObject({ base: 'USD', quote: 'CAD', digits: 5 });
  });

  it('is not traded', () => {
    for (const symbol of dropped) expect(isTraded(symbol)).toBe(false);
    expect(isTraded('EUR/USD')).toBe(true);
  });

  /** A slug that was never a pair is still unknown. */
  it('does not resolve an invented slug', () => {
    expect(slugToPair('XXXYYY')).toBeUndefined();
  });

  it('round-trips every slug that IS registered', () => {
    for (const p of PAIRS) {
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
