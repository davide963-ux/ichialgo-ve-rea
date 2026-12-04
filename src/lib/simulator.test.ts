/**
 * The simulator says what an account would have done, and that number is
 * going to be compared against a real broker statement one day. These pin
 * the two things most likely to make it wrong and hardest to spot: taking
 * pips for money, and taking the site's scoring convention for a fill.
 */
import { describe, expect, it } from 'vitest';
import type { StoredSignal } from '../hooks/useSignalHistory';
import { simulate, tradePips } from './simulator';

/** EUR/USD long, entry 1.1000, stop 10 pips, targets 10/20/30 pips out. */
const row = (over: Partial<StoredSignal> = {}): StoredSignal =>
  ({
    id: String(over.id ?? Math.random()),
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    direction: 'LONG',
    entry: 1.1,
    stop_loss: 1.099,
    take_profit: 1.103,
    targets: [1.101, 1.102, 1.103],
    targets_hit: 0,
    result: 'tp1',
    result_pips: 10,
    exit_price: 1.101,
    exit_at: 1_800_000_000,
    banked_pips: null,
    target_times: null,
    ...over,
  }) as StoredSignal;

describe('tradePips', () => {
  /**
   * THE DIFFERENCE THE WHOLE THING TURNS ON.
   *
   * A trade that reached TP3 is credited 30 pips by the site, because price
   * went 30 pips in its favour. An account that scaled out in thirds
   * collected (10 + 20 + 30) / 3 = 20. Both are true statements about the
   * same trade and only one of them is money.
   */
  it('credits a scaled-out winner the average of its fills, not the furthest', () => {
    const r = row({ targets_hit: 3, result: 'tp3', exit_price: 1.103 });
    expect(tradePips(r, 'full')).toBeCloseTo(30, 6);
    expect(tradePips(r, 'scale')).toBeCloseTo(20, 6);
  });

  it('values the remainder where it actually went, not where it was aimed', () => {
    // TP1 banked, the other two thirds stopped back at break-even.
    const r = row({ targets_hit: 1, result: 'tp1', exit_price: 1.1 });
    // a third at +10, two thirds at 0
    expect(tradePips(r, 'scale')).toBeCloseTo(10 / 3, 6);
    expect(tradePips(r, 'full')).toBeCloseTo(10, 6);
  });

  it('agrees with itself on a stop-out, where there is nothing to scale', () => {
    const r = row({ targets_hit: 0, result: 'sl', exit_price: 1.099 });
    expect(tradePips(r, 'scale')).toBeCloseTo(-10, 6);
    expect(tradePips(r, 'full')).toBeCloseTo(-10, 6);
  });

  it('reads a short the right way round', () => {
    const r = row({
      direction: 'SHORT',
      entry: 1.1,
      stop_loss: 1.101,
      targets: [1.099, 1.098, 1.097],
      targets_hit: 3,
      result: 'tp3',
      exit_price: 1.097,
    });
    expect(tradePips(r, 'full')).toBeCloseTo(30, 6);
    expect(tradePips(r, 'scale')).toBeCloseTo(20, 6);
  });

  it('uses yen pips on a yen cross', () => {
    const r = row({
      symbol: 'USD/JPY',
      entry: 155,
      stop_loss: 154.9,
      targets: [155.1, 155.2, 155.3],
      targets_hit: 1,
      result: 'tp1',
      exit_price: 155.1,
    });
    expect(tradePips(r, 'full')).toBeCloseTo(10, 6);
  });

  /** A trade nobody watched is not a trade that made nothing. */
  describe('refuses to speak for a trade it cannot measure', () => {
    const cases: Record<string, Partial<StoredSignal>> = {
      'still open': { result: 'open', exit_at: null },
      expired: { result: 'expired' },
      'no exit price': { exit_price: null },
      'no entry': { entry: null },
      'no stop': { stop_loss: null },
      'no targets at all': { targets: null, take_profit: null },
    };
    for (const [why, over] of Object.entries(cases)) {
      it(why, () => expect(tradePips(row(over), 'scale')).toBeNull());
    }
  });
});

describe('simulate', () => {
  const at = (n: number) => 1_800_000_000 + n * 3600;

  it('risks a fixed fraction, so the stop size decides the position', () => {
    // Two winners of +1R each (10 pip gain on a 10 pip stop), no costs.
    const out = simulate([row({ id: 'a', exit_at: at(1) }), row({ id: 'b', exit_at: at(2) })], {
      capital: 10_000,
      riskPercent: 1,
      costPips: 0,
      policy: 'full',
    });
    // 10000 -> 10100 -> 10201: compounding, not 2% flat.
    expect(out.final).toBeCloseTo(10_201, 2);
    expect(out.totalR).toBeCloseTo(2, 6);
  });

  /**
   * THE EFFECT THAT MAKES PIPS MISLEADING.
   *
   * A 50-pip winner and a 10-pip loser is +40 pips and sounds good. Sized
   * at a fixed risk it is +1R and -1R: flat. Pips cannot be added across
   * trades with different stops, and this is why.
   */
  it('makes a big-pip win on a wide stop worth the same as a small one', () => {
    const wide = row({
      id: 'wide',
      stop_loss: 1.095,
      targets: [1.105, 1.105, 1.105],
      targets_hit: 3,
      result: 'tp3',
      exit_price: 1.105,
      exit_at: at(1),
    }); // 50 pip stop, 50 pip gain = +1R
    const tight = row({ id: 'tight', targets_hit: 3, result: 'tp3', exit_price: 1.103, exit_at: at(2) });
    const out = simulate([wide, tight], { costPips: 0, policy: 'full' });
    expect(out.points[0]!.r).toBeCloseTo(1, 6);
    expect(out.points[1]!.r).toBeCloseTo(3, 6);
    // 50 pips and 30 pips, but 1R and 3R: the tight stop did three times
    // the work on a fifth of the distance.
  });

  it('charges the cost once per trade, against the stop', () => {
    const out = simulate([row({ targets_hit: 3, result: 'tp3', exit_price: 1.103 })], {
      costPips: 1,
      policy: 'full',
    });
    // 30 pips gross, 1 pip cost, 10 pip stop -> 2.9R
    expect(out.totalR).toBeCloseTo(2.9, 6);
  });

  it('applies trades in the order they CLOSED, because compounding depends on it', () => {
    const later = row({ id: 'later', exit_at: at(9), targets_hit: 3, result: 'tp3', exit_price: 1.103 });
    const sooner = row({ id: 'sooner', exit_at: at(1), result: 'sl', exit_price: 1.099 });
    const out = simulate([later, sooner], { costPips: 0, policy: 'full' });
    expect(out.points.map((p) => p.at)).toEqual([at(1), at(9)]);
  });

  it('reports the drawdown from the peak, not from the start', () => {
    const win = row({ id: 'w', exit_at: at(1), targets_hit: 3, result: 'tp3', exit_price: 1.103 });
    const loss = row({ id: 'l', exit_at: at(2), result: 'sl', exit_price: 1.099 });
    const out = simulate([win, loss], { costPips: 0, policy: 'full', capital: 10_000 });
    // 10000 -> 10300 (peak) -> 10197. The dip is measured against 10300.
    expect(out.maxDrawdownPct).toBeCloseTo((10_300 - 10_197) / 10_300 * 100, 4);
  });

  it('leaves open and expired trades out of every figure', () => {
    const out = simulate(
      [row({ id: 'o', result: 'open', exit_at: null }), row({ id: 'e', result: 'expired', exit_at: at(1) })],
      {},
    );
    expect(out.trades).toBe(0);
    expect(out.final).toBe(out.capital);
  });

  it('cannot size a trade whose stop is its entry, so leaves it out', () => {
    expect(simulate([row({ stop_loss: 1.1 })], {}).trades).toBe(0);
  });

  it('shows no profit factor rather than infinity when nothing has lost', () => {
    const out = simulate([row({ targets_hit: 3, result: 'tp3', exit_price: 1.103 })], { costPips: 0 });
    expect(Number.isFinite(out.profitFactor)).toBe(true);
    expect(out.profitFactor).toBe(0);
  });

  it('filters to one pair when asked', () => {
    const a = row({ id: 'a', symbol: 'EUR/USD', exit_at: at(1) });
    const b = row({ id: 'b', symbol: 'GBP/USD', exit_at: at(2) });
    expect(simulate([a, b], { symbol: 'GBP/USD' }).trades).toBe(1);
  });

  /** The two policies bound the truth; the scale-out one is never higher. */
  it('never reports scaling out as better than closing whole at the target', () => {
    const rows = [
      row({ id: '1', targets_hit: 3, result: 'tp3', exit_price: 1.103, exit_at: at(1) }),
      row({ id: '2', targets_hit: 1, result: 'tp1', exit_price: 1.1, exit_at: at(2) }),
      row({ id: '3', targets_hit: 0, result: 'sl', exit_price: 1.099, exit_at: at(3) }),
    ];
    const scale = simulate(rows, { policy: 'scale' });
    const full = simulate(rows, { policy: 'full' });
    expect(scale.final).toBeLessThanOrEqual(full.final);
  });
});

/**
 * One strategy, two entries, measured apart.
 *
 * On the first 59 closed trades the breakout made +8.8R and the pullback
 * lost 7.8R. Combined that is +1R and looks like a system with no edge;
 * split, it is one entry carrying the other. A total that hides which half
 * is working is the kind of number that keeps a losing rule alive.
 */
describe('simulate by entry type', () => {
  const at = (n: number) => 1_800_000_000 + n * 3600;
  const win = (id: string, entry_type: string, n: number) =>
    row({ id, entry_type, exit_at: at(n), targets_hit: 3, result: 'tp3', exit_price: 1.103 });
  const loss = (id: string, entry_type: string, n: number) =>
    row({ id, entry_type, exit_at: at(n), targets_hit: 0, result: 'sl', exit_price: 1.099 });

  const rows = [
    win('a', 'breakout', 1),
    win('b', 'breakout', 2),
    loss('c', 'pullback', 3),
    loss('d', 'pullback', 4),
  ];

  it('splits the account by which entry fired', () => {
    const breakout = simulate(rows, { entryType: 'breakout', costPips: 0, policy: 'full' });
    const pullback = simulate(rows, { entryType: 'pullback', costPips: 0, policy: 'full' });

    expect(breakout.trades).toBe(2);
    expect(pullback.trades).toBe(2);
    expect(breakout.totalR).toBeCloseTo(6, 6); // two 3R winners
    expect(pullback.totalR).toBeCloseTo(-2, 6); // two 1R losers
  });

  /** The point: the combined figure hides which half is working. */
  it('adds up to the combined run, which is why the combined run hides it', () => {
    const all = simulate(rows, { costPips: 0, policy: 'full' });
    const breakout = simulate(rows, { entryType: 'breakout', costPips: 0, policy: 'full' });
    const pullback = simulate(rows, { entryType: 'pullback', costPips: 0, policy: 'full' });

    expect(all.trades).toBe(4);
    expect(all.totalR).toBeCloseTo(breakout.totalR + pullback.totalR, 6);
    // Combined says "+4R, fine". Split says one entry is losing money.
    expect(all.totalR).toBeGreaterThan(0);
    expect(pullback.totalR).toBeLessThan(0);
  });

  it('takes both when no entry is named', () => {
    expect(simulate(rows, { entryType: null }).trades).toBe(4);
  });

  it('is an empty account for an entry nothing used', () => {
    const out = simulate(rows, { entryType: 'nonesuch' });
    expect(out.trades).toBe(0);
    expect(out.final).toBe(out.capital);
  });

  it('combines with the pair filter rather than replacing it', () => {
    const mixed = [
      win('x', 'breakout', 5),
      row({ id: 'y', symbol: 'GBP/USD', entry_type: 'breakout', exit_at: at(6), targets_hit: 3, result: 'tp3', exit_price: 1.103 }),
    ];
    expect(simulate(mixed, { entryType: 'breakout' }).trades).toBe(2);
    expect(simulate(mixed, { entryType: 'breakout', symbol: 'GBP/USD' }).trades).toBe(1);
  });
});
