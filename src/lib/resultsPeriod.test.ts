/**
 * Which trades a results image covers, and the totals through them.
 *
 * The image is the thing most likely to be posted somewhere public, so a
 * wrong number here travels further than a wrong number on a page.
 */
import { describe, expect, it } from 'vitest';
import type { StoredSignal } from '../hooks/useSignalHistory';
import { buildPeriod, localMidnight, periodLabel, periodRange } from './resultsPeriod';

/** Monday 30 Nov 2026, 12:00 local. */
const MON = new Date(2026, 10, 30, 12, 0, 0).getTime();
const midnight = localMidnight(MON);
const DAY = 86_400;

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

describe('periodRange', () => {
  it('a day is that local day, midnight to midnight', () => {
    const { from, to } = periodRange('day', MON);
    expect(from).toBe(midnight);
    expect(to).toBe(midnight + DAY);
  });

  it('a week is the anchor day plus the six before it', () => {
    const { from, to } = periodRange('week', MON);
    expect(to).toBe(midnight + DAY);
    expect(from).toBe(midnight - 6 * DAY);
  });

  /**
   * The anchor is what makes "yesterday" expressible. A results image is
   * usually made the morning after, so a window that always ended at the
   * clock could never report the day that just finished.
   */
  it('reports a past day when anchored to it', () => {
    // DAY is seconds; the anchor is milliseconds.
    const yesterday = MON - DAY * 1000;
    const { from, to } = periodRange('day', yesterday);
    expect(from).toBe(midnight - DAY);
    expect(to).toBe(midnight);
  });
});

describe('buildPeriod', () => {
  it('counts a trade by when it CLOSED, not when it opened', () => {
    const r = buildPeriod([row({ bar_time: midnight - 500_000, exit_at: midnight + 60 })], {
      period: 'day',
      anchor: MON,
    });
    expect(r.trades).toBe(1);
  });

  it('excludes trades that closed before or after the window', () => {
    const before = buildPeriod([row({ exit_at: midnight - 60 })], { period: 'day', anchor: MON });
    const after = buildPeriod([row({ exit_at: midnight + DAY })], { period: 'day', anchor: MON });
    expect(before.trades).toBe(0);
    expect(after.trades).toBe(0);
  });

  it('leaves out trades that are still open', () => {
    expect(
      buildPeriod([row({ result: 'open', exit_at: null, result_pips: null })], { period: 'day', anchor: MON })
        .trades,
    ).toBe(0);
  });

  it("counts 'expired' but puts no pips on it", () => {
    // It happened and was not measured, which is not the same as it not
    // having happened. Counting it as zero pips would put a number on an
    // unobserved outcome; leaving it out of the count would hide a trade.
    const r = buildPeriod([row({ result: 'expired', result_pips: null })], { period: 'day', anchor: MON });
    expect(r.trades).toBe(1);
    expect(r.expired).toBe(1);
    expect(r.totalPips).toBe(0);
    expect(r.points).toEqual([]);
  });

  it('always reconciles: tp + sl + be + expired is the trade count', () => {
    const r = buildPeriod(
      [
        row({ result: 'tp2', result_pips: 40, exit_at: midnight + 1 }),
        row({ result: 'sl', result_pips: -22, exit_at: midnight + 2 }),
        row({ result: 'be', result_pips: 1, exit_at: midnight + 3 }),
        row({ result: 'expired', result_pips: null, exit_at: midnight + 4 }),
      ],
      { period: 'day', anchor: MON },
    );
    expect(r.tp + r.sl + r.be + r.expired).toBe(r.trades);
    expect([r.tp, r.sl, r.be, r.expired]).toEqual([1, 1, 1, 1]);
    expect(r.totalPips).toBeCloseTo(19, 6);
  });

  it('totals the pips across every pair', () => {
    const r = buildPeriod(
      [
        row({ symbol: 'EUR/USD', result_pips: 22, exit_at: midnight + 1 }),
        row({ symbol: 'USD/JPY', result_pips: 30, exit_at: midnight + 2 }),
        row({ symbol: 'GBP/USD', result_pips: -25, result: 'sl', exit_at: midnight + 3 }),
      ],
      { period: 'day', anchor: MON },
    );
    expect(r.totalPips).toBeCloseTo(27, 6);
    expect(r.trades).toBe(3);
    expect(r.wins).toBe(2);
  });

  it('splits the total by pair, best first', () => {
    const r = buildPeriod(
      [
        row({ symbol: 'EUR/USD', result_pips: 10, exit_at: midnight + 1 }),
        row({ symbol: 'USD/JPY', result_pips: 40, exit_at: midnight + 2 }),
        row({ symbol: 'EUR/USD', result_pips: 5, exit_at: midnight + 3 }),
      ],
      { period: 'day', anchor: MON },
    );
    expect(r.byPair.map((p) => [p.symbol, p.pips, p.trades])).toEqual([
      ['USD/JPY', 40, 1],
      ['EUR/USD', 15, 2],
    ]);
  });

  it('narrows to one pair when asked', () => {
    const r = buildPeriod(
      [
        row({ symbol: 'EUR/USD', result_pips: 10, exit_at: midnight + 1 }),
        row({ symbol: 'USD/JPY', result_pips: 40, exit_at: midnight + 2 }),
      ],
      { period: 'day', symbol: 'EUR/USD', anchor: MON },
    );
    expect(r.trades).toBe(1);
    expect(r.totalPips).toBe(10);
  });

  it('accumulates the curve in the order trades closed', () => {
    const r = buildPeriod(
      [
        row({ result_pips: -20, result: 'sl', exit_at: midnight + 200 }),
        row({ result_pips: 40, exit_at: midnight + 100 }),
      ],
      { period: 'day', anchor: MON },
    );
    expect(r.points.map((p) => p.cum)).toEqual([40, 20]);
  });

  it('counts every tp as a win and nothing else', () => {
    const r = buildPeriod(
      [
        row({ result: 'tp1', exit_at: midnight + 1 }),
        row({ result: 'tp3', exit_at: midnight + 2 }),
        row({ result: 'sl', result_pips: -20, exit_at: midnight + 3 }),
        row({ result: 'be', result_pips: 1, exit_at: midnight + 4 }),
      ],
      { period: 'day', anchor: MON },
    );
    expect(r.trades).toBe(4);
    expect(r.wins).toBe(2);
  });

  it('is empty, not broken, with nothing to show', () => {
    expect(buildPeriod([], { period: 'week', anchor: MON })).toMatchObject({
      trades: 0,
      wins: 0,
      totalPips: 0,
      points: [],
      byPair: [],
    });
  });
});

describe('periodLabel', () => {
  it('names the weekday for a single day', () => {
    expect(periodLabel('day', MON)).toContain('Monday');
  });

  it('spans the dates for a week', () => {
    // Locale-agnostic: the order of day and month is the runtime's business.
    const label = periodLabel('week', MON);
    for (const part of ['24', '30', '2026']) expect(label).toContain(part);
  });
});
