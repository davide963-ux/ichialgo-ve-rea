/**
 * Reading a running trade off the wire.
 *
 * The header card is the one place a position is shown on every page, so a
 * row that maps wrong is wrong everywhere at once. Postgres sends numerics
 * over JSON as strings, which is the trap this covers: a coercion that
 * quietly produced NaN would render as a blank price rather than as a
 * failure anyone would notice.
 */
import { describe, expect, it } from 'vitest';
import { toActiveSignal } from './useActiveSignals';

const wire = {
  id: 'ichimoku|EUR/USD|30M|1795996800',
  symbol: 'EUR/USD',
  timeframe: '30M',
  direction: 'LONG',
  // As Postgres sends double precision over JSON.
  entry: '1.16941',
  stop_loss: '1.16529',
  take_profit: '1.18177',
  targets: [1.17353, 1.17765, 1.18177],
  targets_hit: 1,
  break_even: '1.17041',
  entry_type: 'pullback',
  bar_time: '1795996800',
};

describe('toActiveSignal', () => {
  it('turns Postgres strings into numbers', () => {
    const s = toActiveSignal(wire);
    expect(s.entry).toBeCloseTo(1.16941, 9);
    expect(s.stop_loss).toBeCloseTo(1.16529, 9);
    expect(s.break_even).toBeCloseTo(1.17041, 9);
    expect(s.bar_time).toBe(1795996800);
    expect(s.targets_hit).toBe(1);
    expect(s.targets).toEqual([1.17353, 1.17765, 1.18177]);
  });

  /**
   * A row from before three targets existed has no `targets`, and one that
   * has not reached a target yet has a null `targets_hit`. Neither is an
   * error and neither may become 0 by accident — "no targets recorded" and
   * "zero targets banked" read the same on screen but mean different things
   * about the data.
   */
  it('keeps a missing array missing rather than inventing an empty one', () => {
    const s = toActiveSignal({ ...wire, targets: null, targets_hit: null });
    expect(s.targets).toBeNull();
    expect(s.targets_hit).toBeNull();
  });

  it('never lets an unusable number through as NaN', () => {
    const s = toActiveSignal({ ...wire, entry: '', stop_loss: 'n/a', take_profit: undefined });
    expect(s.entry).toBeNull();
    expect(s.stop_loss).toBeNull();
    expect(s.take_profit).toBeNull();
  });

  /** Only two directions exist; anything else is read as the safer one. */
  it('reads the direction strictly', () => {
    expect(toActiveSignal({ ...wire, direction: 'SHORT' }).direction).toBe('SHORT');
    expect(toActiveSignal({ ...wire, direction: 'sideways' }).direction).toBe('LONG');
  });

  it('drops a non-numeric target rather than rendering it', () => {
    const s = toActiveSignal({ ...wire, targets: [1.1, 'x', 1.3] });
    expect(s.targets).toEqual([1.1, 1.3]);
  });
});
