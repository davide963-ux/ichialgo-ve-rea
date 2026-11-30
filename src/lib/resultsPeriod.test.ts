/**
 * Which trades a results image covers, and what the curve through them is.
 *
 * The image is the thing most likely to be posted somewhere public, so a
 * wrong number here travels further than a wrong number on a page.
 */
import { describe, expect, it } from 'vitest';
import type { StoredSignal } from '../hooks/useSignalHistory';
import { buildPeriod, periodStart } from './resultsPeriod';

/** Monday 30 Nov 2026, 12:00 local. */
const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();
const midnight = periodStart('day', NOW);

const row = (over: Partial<StoredSignal>): StoredSignal =>
  ({
    id: String(over.exit_at ?? Math.random()),
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: midnight,
    detected_at: midnight,
    source: 'candle',
    direction: 'LONG',
    result: 'tp1',
    result_pips: 10,
    stop_pips: 20,
    exit_at: midnight + 3600,
    targets: null,
    targets_hit: null,
    banked_pips: null,
    ...over,
  }) as StoredSignal;

describe('periodStart', () => {
  it('a day starts at local midnight today', () => {
    expect(periodStart('day', NOW)).toBe(Math.floor(new Date(2026, 10, 30).getTime() / 1000));
  });

  it('a week is today plus the six days before it', () => {
    expect(periodStart('week', NOW)).toBe(Math.floor(new Date(2026, 10, 24).getTime() / 1000));
  });
});

describe('buildPeriod', () => {
  it('counts a trade by when it CLOSED, not when it opened', () => {
    // Entered last week, closed today: it is today's result, because that
    // is when the money moved.
    const r = buildPeriod([row({ bar_time: midnight - 500_000, exit_at: midnight + 60 })], {
      period: 'day',
      now: NOW,
    });
    expect(r.trades).toBe(1);
  });

  it('leaves out a trade that closed before the period', () => {
    expect(buildPeriod([row({ exit_at: midnight - 60 })], { period: 'day', now: NOW }).trades).toBe(0);
  });

  it('leaves out trades that are still open', () => {
    expect(
      buildPeriod([row({ result: 'open', exit_at: null, result_pips: null })], { period: 'day', now: NOW }).trades,
    ).toBe(0);
  });

  it("leaves out 'expired', which was never observed", () => {
    // Counting it as zero would put a number on an outcome nobody saw.
    expect(
      buildPeriod([row({ result: 'expired', result_pips: null })], { period: 'day', now: NOW }).trades,
    ).toBe(0);
  });

  describe('combining pairs', () => {
    /**
     * The rule this project keeps everywhere else: a USD/JPY pip and a
     * EUR/USD pip are different amounts of money. R divides each result by
     * the risk that trade took, which is unit-free and adds honestly.
     */
    it('uses R across pairs, never pips', () => {
      const r = buildPeriod(
        [
          row({ symbol: 'EUR/USD', result_pips: 20, stop_pips: 20, exit_at: midnight + 1 }),
          row({ symbol: 'USD/JPY', result_pips: 30, stop_pips: 10, exit_at: midnight + 2 }),
        ],
        { period: 'day', now: NOW },
      );
      expect(r.unit).toBe('R');
      // 1R then 3R — not 50 "pips".
      expect(r.points.map((p) => p.value)).toEqual([1, 3]);
      expect(r.points[1]!.cum).toBe(4);
    });

    it('uses pips when a single pair is selected', () => {
      const r = buildPeriod([row({ result_pips: 20, stop_pips: 20 })], {
        period: 'day',
        symbol: 'EUR/USD',
        now: NOW,
      });
      expect(r.unit).toBe('pips');
      expect(r.points[0]!.value).toBe(20);
    });

    it('drops a trade with no risk rather than counting it as zero', () => {
      // R is undefined without a stop distance. Plotting it at 0 would say
      // the trade broke even, which is a different claim.
      const r = buildPeriod([row({ stop_pips: 0 })], { period: 'day', now: NOW });
      expect(r.trades).toBe(0);
    });
  });

  it('accumulates in the order trades closed', () => {
    const r = buildPeriod(
      [
        row({ result_pips: -20, stop_pips: 20, result: 'sl', exit_at: midnight + 200 }),
        row({ result_pips: 40, stop_pips: 20, exit_at: midnight + 100 }),
      ],
      { period: 'day', now: NOW },
    );
    // Closed at +100 first, then at +200: +2R then back to +1R.
    expect(r.points.map((p) => p.cum)).toEqual([2, 1]);
  });

  it('counts every tp as a win and nothing else', () => {
    const r = buildPeriod(
      [
        row({ result: 'tp1', exit_at: midnight + 1 }),
        row({ result: 'tp3', exit_at: midnight + 2 }),
        row({ result: 'sl', result_pips: -20, exit_at: midnight + 3 }),
        row({ result: 'be', result_pips: 1, exit_at: midnight + 4 }),
      ],
      { period: 'day', now: NOW },
    );
    expect(r.trades).toBe(4);
    expect(r.wins).toBe(2);
  });

  it('is empty, not broken, with nothing to show', () => {
    const r = buildPeriod([], { period: 'week', now: NOW });
    expect(r).toMatchObject({ trades: 0, wins: 0, points: [] });
  });
});
