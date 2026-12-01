/**
 * Pip arithmetic.
 *
 * `openPips` is shown beside a live price and changes every tick, so a sign
 * error here reads as a winning trade when it is losing. A short is in
 * profit when price is BELOW its entry, which is the part worth pinning.
 */
import { describe, expect, it } from 'vitest';
import { openPips, pipSize, pipsFigure, signedPips, toPips } from './pips';

describe('pipSize', () => {
  it('is 0.01 for a yen cross and 0.0001 for the rest', () => {
    expect(pipSize('USD/JPY')).toBeCloseTo(0.01, 10);
    expect(pipSize('EUR/JPY')).toBeCloseTo(0.01, 10);
    expect(pipSize('EUR/USD')).toBeCloseTo(0.0001, 10);
  });
});

describe('toPips', () => {
  it('converts a price distance for the pair', () => {
    expect(toPips('EUR/USD', 0.0022)).toBeCloseTo(22, 6);
    expect(toPips('USD/JPY', 0.22)).toBeCloseTo(22, 6);
  });
});

describe('openPips', () => {
  it('is positive for a long above its entry', () => {
    expect(openPips('EUR/USD', 'LONG', 1.1, 1.1018)).toBeCloseTo(18, 6);
  });

  it('is negative for a long below its entry', () => {
    expect(openPips('EUR/USD', 'LONG', 1.1, 1.0985)).toBeCloseTo(-15, 6);
  });

  it('is positive for a SHORT below its entry', () => {
    // The sign that matters: a short making money is price going down.
    expect(openPips('EUR/USD', 'SHORT', 1.1, 1.0978)).toBeCloseTo(22, 6);
  });

  it('is negative for a short above its entry', () => {
    expect(openPips('EUR/USD', 'SHORT', 1.1, 1.1022)).toBeCloseTo(-22, 6);
  });

  it('uses yen pips on a yen cross', () => {
    expect(openPips('USD/JPY', 'LONG', 155.0, 155.2)).toBeCloseTo(20, 6);
  });

  it('is null rather than NaN when anything is missing', () => {
    for (const [entry, price] of [
      [null, 1.1],
      [1.1, null],
      [undefined, 1.1],
      [1.1, undefined],
      [Number.NaN, 1.1],
      [1.1, Number.NaN],
    ] as const) {
      expect(openPips('EUR/USD', 'LONG', entry, price), `${entry} ${price}`).toBeNull();
    }
  });

  it('is zero at the entry, not a rounding artefact', () => {
    expect(openPips('EUR/USD', 'LONG', 1.1, 1.1)).toBeCloseTo(0, 10);
  });
});

describe('signedPips', () => {
  it('signs gains and losses, with a real minus', () => {
    expect(signedPips(18.23)).toBe('+18.2 pips');
    expect(signedPips(-22)).toBe('−22.0 pips');
    expect(signedPips(0)).toBe('0.0 pips');
  });

  it('is an em dash when there is nothing to show', () => {
    expect(signedPips(null)).toBe('—');
    expect(signedPips(Number.NaN)).toBe('—');
  });
});

describe('pipsFigure', () => {
  it('drops the unit but keeps the sign, for dense rows', () => {
    expect(pipsFigure(31.04)).toBe('+31.0');
    expect(pipsFigure(-15)).toBe('\u221215.0');
    expect(pipsFigure(0)).toBe('0.0');
  });

  it('is an em dash when there is nothing to show', () => {
    expect(pipsFigure(null)).toBe('\u2014');
    expect(pipsFigure(Number.NaN)).toBe('\u2014');
  });
});
