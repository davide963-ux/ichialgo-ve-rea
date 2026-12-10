import { describe, expect, it } from 'vitest';
import { buildCurve, maxDrawdownOf, summarise, tradeR } from './equity';
import type { StoredSignal } from '../hooks/useSignalHistory';

/**
 * A LONG trade whose stop is 100 points away, so the three targets sit at
 * exactly 1R, 2R and 3R. Every expectation below is therefore a whole number
 * and can be checked by hand.
 */
function long(over: Partial<StoredSignal> = {}): StoredSignal {
  return {
    id: 'x',
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: 1000,
    detected_at: 1000,
    source: 'candle',
    direction: 'LONG',
    entry: 1.0,
    stop_loss: 0.99,
    stop_pips: 100,
    targets: [1.01, 1.02, 1.03],
    targets_hit: 0,
    exit_price: null,
    exit_at: 2000,
    result: 'sl',
    result_pips: null,
    // Columns the curve never reads, present so the type is satisfied.
    kumo: null, kijun: null, tenkan: null, senkou_a: null, senkou_b: null,
    senkou_ahead_a: null, senkou_ahead_b: null, distance_pips: null,
    range_pips: null, cloud_pips: null, score: null, checks_total: null,
    checks: null, take_profit: null, break_even: null, target_times: null,
    banked_pips: null, entry_type: 'breakout', bars_held: null,
    ...over,
  } as StoredSignal;
}

describe('tradeR — the two conventions', () => {
  it('scores a full stop at −1R under both', () => {
    const s = long({ result: 'sl', exit_price: 0.99, result_pips: -100 });
    expect(tradeR(s, 'fills')).toBeCloseTo(-1, 6);
    expect(tradeR(s, 'full')).toBeCloseTo(-1, 6);
  });

  it('splits a TP3 into +2R by the fills but +3R at full size', () => {
    // A third off at 1R, a third at 2R, a third at 3R → (1+2+3)/3 = 2R.
    // `result_pips` records the furthest level reached, as if the whole
    // position had been carried to 3R.
    const s = long({ result: 'tp3', targets_hit: 3, exit_price: 1.03, result_pips: 300 });
    expect(tradeR(s, 'fills')).toBeCloseTo(2, 6);
    expect(tradeR(s, 'full')).toBeCloseTo(3, 6);
  });

  it('prices the remainder of a TP1 at the price it actually left', () => {
    // 1R banked on a third; the other two thirds stopped back at entry.
    const s = long({ result: 'tp1', targets_hit: 1, exit_price: 1.0, result_pips: 100 });
    expect(tradeR(s, 'fills')).toBeCloseTo(1 / 3, 6);
    // And when that remainder was stopped out properly, the trade is a loss
    // overall despite having banked a target.
    const bad = long({ result: 'tp1', targets_hit: 1, exit_price: 0.99, result_pips: 100 });
    expect(tradeR(bad, 'fills')).toBeCloseTo(1 / 3 - 2 / 3, 6);
    // The full-size convention cannot see that at all.
    expect(tradeR(bad, 'full')).toBeCloseTo(1, 6);
  });

  it('mirrors the arithmetic for a SHORT', () => {
    const s = long({
      direction: 'SHORT', entry: 1.0, stop_loss: 1.01,
      targets: [0.99, 0.98, 0.97], result: 'tp2', targets_hit: 2,
      exit_price: 1.0, result_pips: 200,
    });
    // (1R + 2R)/3 banked, final third out at entry.
    expect(tradeR(s, 'fills')).toBeCloseTo(1, 6);
  });

  it('refuses to speak about a trade that has not resolved', () => {
    for (const result of ['open', 'expired', 'nofill'] as const) {
      expect(tradeR(long({ result, exit_price: 1.02, result_pips: 200 }), 'fills')).toBeNull();
      expect(tradeR(long({ result, exit_price: 1.02, result_pips: 200 }), 'full')).toBeNull();
    }
  });

  it('returns null rather than zero when a column it needs is missing', () => {
    expect(tradeR(long({ result: 'sl', exit_price: null }), 'fills')).toBeNull();
    expect(tradeR(long({ result: 'sl', result_pips: null }), 'full')).toBeNull();
    expect(tradeR(long({ result: 'sl', exit_price: 0.99, entry: null }), 'fills')).toBeNull();
    // A zero-width stop would divide by zero.
    expect(tradeR(long({ result: 'sl', exit_price: 1, stop_loss: 1 }), 'fills')).toBeNull();
    expect(tradeR(long({ result: 'sl', stop_pips: 0, result_pips: 0 }), 'full')).toBeNull();
  });
});

describe('buildCurve', () => {
  const win = (id: string, at: number) =>
    long({ id, result: 'tp3', targets_hit: 3, exit_price: 1.03, exit_at: at, result_pips: 300 });
  const loss = (id: string, at: number) =>
    long({ id, result: 'sl', exit_price: 0.99, exit_at: at, result_pips: -100 });

  it('accumulates in close order, not in the order the API returned', () => {
    // Handed to it newest-first, as /api/signals sends them.
    const curve = buildCurve([win('c', 3000), loss('b', 2000), win('a', 1000)], 'fills');
    expect(curve.map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(curve.map((p) => Number(p.equity.toFixed(4)))).toEqual([2, 1, 3]);
  });

  it('drops unresolved trades instead of flat-lining the curve through them', () => {
    const curve = buildCurve([win('a', 1000), long({ id: 'b', result: 'open', exit_at: 2000 })], 'fills');
    expect(curve).toHaveLength(1);
  });

  it('falls back to the entry bar when a row has no exit time', () => {
    const curve = buildCurve([long({ id: 'a', result: 'sl', exit_price: 0.99, exit_at: null, bar_time: 500 })], 'fills');
    expect(curve[0]?.at).toBe(500);
  });

  it('tracks the running peak and the distance below it', () => {
    const curve = buildCurve([win('a', 1000), loss('b', 2000), loss('c', 3000)], 'fills');
    expect(curve.map((p) => p.peak)).toEqual([2, 2, 2]);
    expect(curve.map((p) => Number(p.drawdown.toFixed(4)))).toEqual([0, 1, 2]);
  });

  it('orders ties by id so the curve is stable across reloads', () => {
    const a = buildCurve([loss('b', 1000), win('a', 1000)], 'fills').map((p) => p.id);
    const b = buildCurve([win('a', 1000), loss('b', 1000)], 'fills').map((p) => p.id);
    expect(a).toEqual(b);
  });
});

describe('maxDrawdownOf', () => {
  const at = (id: string, time: number, r: 'win' | 'loss') =>
    r === 'win'
      ? long({ id, result: 'tp3', targets_hit: 3, exit_price: 1.03, exit_at: time })
      : long({ id, result: 'sl', exit_price: 0.99, exit_at: time });

  it('is null for a curve that never fell', () => {
    expect(maxDrawdownOf(buildCurve([at('a', 1, 'win'), at('b', 2, 'win')], 'fills'))).toBeNull();
  });

  it('measures from the running peak, not from the all-time high', () => {
    // +2, −1, −1, +2, −1  →  equity 2,1,0,2,1
    // The deepest fall is the 2R one from the first peak, not the 1R one
    // from the second, even though both peaks are 2R.
    const dd = maxDrawdownOf(
      buildCurve(
        [at('a', 1, 'win'), at('b', 2, 'loss'), at('c', 3, 'loss'), at('d', 4, 'win'), at('e', 5, 'loss')],
        'fills',
      ),
    );
    expect(dd?.depth).toBeCloseTo(2, 6);
    expect(dd?.from).toBeCloseTo(2, 6);
    expect(dd?.peakAt).toBe(1);
    expect(dd?.troughAt).toBe(3);
    expect(dd?.recovered).toBe(true);
  });

  it('counts a fall from the zero start, so an immediate losing run is a drawdown', () => {
    const dd = maxDrawdownOf(buildCurve([at('a', 1, 'loss'), at('b', 2, 'loss')], 'fills'));
    expect(dd?.depth).toBeCloseTo(2, 6);
    expect(dd?.from).toBe(0);
    expect(dd?.recovered).toBe(false);
  });

  it('says a drawdown is unrecovered while equity is still below that peak', () => {
    // +2, −1, −1, +2 would recover exactly; stop one trade short of it.
    const dd = maxDrawdownOf(buildCurve([at('a', 1, 'win'), at('b', 2, 'loss'), at('c', 3, 'loss')], 'fills'));
    expect(dd?.recovered).toBe(false);
  });

  it('is null for an empty curve', () => {
    expect(maxDrawdownOf([])).toBeNull();
  });
});

describe('summarise', () => {
  const win = (id: string, t: number) =>
    long({ id, result: 'tp3', targets_hit: 3, exit_price: 1.03, exit_at: t });
  const loss = (id: string, t: number) => long({ id, result: 'sl', exit_price: 0.99, exit_at: t });
  const scratch = (id: string, t: number) =>
    long({ id, result: 'be', exit_price: 1.0001, exit_at: t });

  it('counts a break-even as neither a win nor a loss', () => {
    const s = summarise(buildCurve([win('a', 1), loss('b', 2), scratch('c', 3)], 'fills'));
    expect([s.wins, s.losses, s.scratches]).toEqual([1, 1, 1]);
    expect(s.trades).toBe(3);
  });

  it('reports expectancy per trade, including the scratches in the divisor', () => {
    // +2R, −1R, and a break-even that left 0.0001 above entry on a 0.01
    // stop — a +0.01R scratch. Net 1.01R over three trades.
    const s = summarise(buildCurve([win('a', 1), loss('b', 2), scratch('c', 3)], 'fills'));
    expect(s.net).toBeCloseTo(1.01, 6);
    expect(s.expectancy).toBeCloseTo(1.01 / 3, 6);
  });

  it('divides gross win by gross loss for the profit factor', () => {
    const s = summarise(buildCurve([win('a', 1), win('b', 2), loss('c', 3)], 'fills'));
    expect(s.profitFactor).toBeCloseTo(4, 6);
    expect(s.avgWin).toBeCloseTo(2, 6);
    expect(s.avgLoss).toBeCloseTo(-1, 6);
  });

  it('leaves the profit factor null when nothing has lost, rather than reporting infinity', () => {
    expect(summarise(buildCurve([win('a', 1)], 'fills')).profitFactor).toBeNull();
    expect(summarise(buildCurve([win('a', 1)], 'fills')).avgLoss).toBeNull();
  });

  it('finds the worst losing streak, and does not let a scratch continue one', () => {
    const curve = buildCurve(
      [loss('a', 1), loss('b', 2), scratch('c', 3), loss('d', 4), win('e', 5), loss('f', 6)],
      'fills',
    );
    expect(summarise(curve).worstStreak).toBe(2);
  });

  it('is all zeroes and nulls on an empty curve rather than NaN', () => {
    const s = summarise([]);
    expect(s).toMatchObject({ trades: 0, net: 0, peak: 0, expectancy: 0, worstStreak: 0 });
    expect(s.maxDrawdown).toBeNull();
    expect(s.profitFactor).toBeNull();
    expect(Number.isNaN(s.expectancy)).toBe(false);
  });
});
