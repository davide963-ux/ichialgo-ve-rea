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
  const dropped = ['USD/CAD', 'USD/CHF', 'CHF/JPY', 'GBP/JPY'];

  it('is out of the scanner', () => {
    const scanned = PAIRS.map((p) => p.symbol);
    for (const symbol of dropped) {
      expect(scanned, `${symbol} was dropped but is still scanned`).not.toContain(symbol);
    }
  });

  it('no longer resolves its slug, so the page 404s instead of rendering empty', () => {
    expect(slugToPair('USDCHF')).toBeUndefined();
    expect(slugToPair('USDCAD')).toBeUndefined();
    expect(slugToPair('CHFJPY')).toBeUndefined();
    expect(slugToPair('GBPJPY')).toBeUndefined();
  });

  it('is still DESCRIBED correctly, which is what resolves an open trade on it', () => {
    // getPair falls back to makePair for anything not registered, so a
    // position left open on a delisted pair can still be priced and closed.
    expect(getPair('USD/CHF')).toMatchObject({ base: 'USD', quote: 'CHF', digits: 5 });
    expect(getPair('USD/CAD')).toMatchObject({ base: 'USD', quote: 'CAD', digits: 5 });
    // The past trades of these two are still shown, so they need yen decimals.
    expect(getPair('CHF/JPY')).toMatchObject({ base: 'CHF', quote: 'JPY', digits: 3 });
    expect(getPair('GBP/JPY')).toMatchObject({ base: 'GBP', quote: 'JPY', digits: 3 });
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

describe('the yen cross', () => {
  it('is scanned', () => {
    expect(PAIRS.map((p) => p.symbol)).toContain('AUD/JPY');
  });

  /**
   * Three decimals and a 0.01 pip, derived from the quote currency rather
   * than listed anywhere. This is the whole reason adding a yen cross needs
   * no code: get it wrong and every stop on the pair is out by a factor of
   * a hundred.
   */
  it('is quoted like a yen pair, which nothing had to be told', () => {
    expect(getPair('AUD/JPY')).toMatchObject({ base: 'AUD', quote: 'JPY', digits: 3 });
  });

  /**
   * A cross has no USD leg, so the calculator cannot read its pip value off
   * the entry price — it converts through USD/<quote>. For AUD/JPY that
   * is USD/JPY, so USD/JPY has to stay scanned for the calculator to price
   * it.
   */
  it('can be priced, because USD/JPY is still scanned', () => {
    expect(PAIRS.map((p) => p.symbol)).toContain('USD/JPY');
  });

  it('did not bring USD/CHF back with it', () => {
    expect(PAIRS.map((p) => p.symbol)).not.toContain('USD/CHF');
  });
});

describe('the scanned universe', () => {
  it('is the six pairs, with no duplicates', () => {
    const scanned = PAIRS.map((p) => p.symbol);
    expect(scanned).toHaveLength(6);
    expect(new Set(scanned).size).toBe(6);
  });

  /**
   * One Twelve Data request per pair per run, against six free keys worth
   * 48 credits a minute. The per-minute ceiling is the one a single scan can
   * hit on its own, so it is the one asserted here.
   */
  it('fits one scan inside the per-minute credit budget', () => {
    const KEYS = 6;
    const PER_MINUTE_PER_KEY = 8;
    expect(PAIRS.length).toBeLessThanOrEqual(KEYS * PER_MINUTE_PER_KEY);
  });
});
