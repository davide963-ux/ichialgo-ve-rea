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

  /**
   * The bug this replaced: the window was the last seven days, so asked on
   * a Tuesday it answered with last Tuesday to this Tuesday. Nobody means
   * that by "this week".
   */
  it('a week starts on the Monday of the anchor\'s own week', () => {
    // Anchored on a Wednesday: Monday through the end of Wednesday.
    const wed = new Date(2026, 11, 9, 12, 0, 0).getTime(); // Wed 9 Dec 2026
    const monMidnight = localMidnight(new Date(2026, 11, 7, 0, 0, 0).getTime());
    const { from, to } = periodRange('week', wed);
    expect(from).toBe(monMidnight);
    expect(to).toBe(localMidnight(wed) + DAY);
    expect((to - from) / DAY).toBe(3);
  });

  it('a week anchored on its own Monday is one day', () => {
    const { from, to } = periodRange('week', MON);
    expect(from).toBe(midnight);
    expect(to).toBe(midnight + DAY);
  });

  /** Sunday is the END of the week here, not the start of the next one. */
  it('a week anchored on Sunday is the full Monday-to-Sunday seven days', () => {
    const sun = new Date(2026, 11, 13, 12, 0, 0).getTime(); // Sun 13 Dec 2026
    const { from, to } = periodRange('week', sun);
    expect(from).toBe(localMidnight(new Date(2026, 11, 7, 0, 0, 0).getTime()));
    expect((to - from) / DAY).toBe(7);
  });

  /** Every day of one week must agree on where that week began. */
  it('gives the same Monday for every day of the same week', () => {
    const mondays = new Set(
      [7, 8, 9, 10, 11, 12, 13].map(
        (d) => periodRange('week', new Date(2026, 11, d, 15, 30, 0).getTime()).from,
      ),
    );
    expect(mondays.size).toBe(1);
  });

  /** It must not run on into the week before. */
  it('never reaches back past its own Monday', () => {
    for (let d = 7; d <= 13; d++) {
      const at = new Date(2026, 11, d, 23, 59, 0).getTime();
      const { from, to } = periodRange('week', at);
      expect(to - from, `Dec ${d}`).toBeLessThanOrEqual(7 * DAY);
      expect(new Date(from * 1000).getDay(), `Dec ${d}`).toBe(1); // Monday
    }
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
    const label = periodLabel('week', new Date(2026, 11, 9, 12, 0, 0).getTime());
    for (const part of ['7', '9', '2026']) expect(label).toContain(part);
  });

  /** "8 – 8 Dec 2026" reads like a mistake, so it collapses. */
  it('names a month, and how far into it the figures go', () => {
    const at = (m: number, d: number) => periodLabel('month', new Date(2026, m, d, 12).getTime());
    expect(at(11, 27)).toBe('1 – 27 December 2026');
    expect(at(11, 1)).toBe('1 December 2026');
    expect(at(10, 30)).toBe('November 2026');
  });

  it('shows a single date for a week that is only its Monday', () => {
    const label = periodLabel('week', MON);
    expect(label).not.toContain('–');
    expect(label).toContain('30');
  });
});

/**
 * A running trade that has banked a target.
 *
 * The complaint this answers: a position that hit TP1 and was still open
 * contributed NOTHING to the day, although a third of it was closed and the
 * pips were made. These pin the rule that replaced it — a period is credited
 * with what the trade gained inside it, and counted once, on the day it
 * first banked something.
 */
describe('buildPeriod with a running trade', () => {
  /** EUR/USD long from 1.1000, targets 22/44/66 pips out. */
  const running = (over: Partial<StoredSignal>): StoredSignal =>
    row({
      symbol: 'EUR/USD',
      direction: 'LONG',
      entry: 1.1,
      targets: [1.1022, 1.1044, 1.1066],
      result: 'open',
      result_pips: null,
      exit_at: null,
      ...over,
    });

  it('credits the day a target banks, while the trade is still open', () => {
    const r = buildPeriod([running({ targets_hit: 1, target_times: [midnight + 3600, null, null] })], {
      period: 'day',
      anchor: MON,
    });
    expect(r.totalPips).toBeCloseTo(22, 6);
    expect(r.trades).toBe(1);
    expect(r.tp).toBe(1);
    expect(r.wins).toBe(1);
    // A banked target cannot be given back, so it is never a pending result.
    expect(r.sl + r.be + r.expired).toBe(0);
  });

  it('shows nothing for a running trade that has banked nothing', () => {
    const r = buildPeriod([running({ targets_hit: 0, target_times: [null, null, null] })], {
      period: 'day',
      anchor: MON,
    });
    expect(r.trades).toBe(0);
    expect(r.totalPips).toBe(0);
    expect(r.points).toHaveLength(0);
  });

  /**
   * The spread-across-days case, which is the whole reason the credit is a
   * difference rather than a total. Each day takes only what it added, so no
   * pip is reported twice.
   */
  describe('a trade that banks across three days', () => {
    // TP1 Monday, TP2 Tuesday, closed at TP3 Wednesday for the full 66.
    const trade = running({
      targets_hit: 3,
      target_times: [midnight + 3600, midnight + DAY + 3600, midnight + 2 * DAY + 3600],
      result: 'tp3',
      result_pips: 66,
      exit_at: midnight + 2 * DAY + 3600,
    });
    const WED = MON + 2 * DAY * 1000;
    const day = (anchor: number) => buildPeriod([trade], { period: 'day', anchor });

    it('gives each day only the distance gained that day', () => {
      expect(day(MON).totalPips).toBeCloseTo(22, 6);
      expect(day(MON + DAY * 1000).totalPips).toBeCloseTo(22, 6);
      expect(day(WED).totalPips).toBeCloseTo(22, 6);
    });

    it('counts the position once, on the day it first banked', () => {
      expect(day(MON).trades).toBe(1);
      expect(day(MON).tp).toBe(1);
      // Tuesday and Wednesday carry its pips without counting it again —
      // one position must not read as three in a week.
      expect(day(MON + DAY * 1000).trades).toBe(0);
      expect(day(WED).trades).toBe(0);
    });

    it('adds up: the days sum to the week, and the week counts one trade', () => {
      const week = buildPeriod([trade], { period: 'week', anchor: WED });
      const days = day(MON).totalPips + day(MON + DAY * 1000).totalPips + day(WED).totalPips;
      expect(week.totalPips).toBeCloseTo(66, 6);
      expect(week.totalPips).toBeCloseTo(days, 6);
      expect(week.trades).toBe(1);
      expect(week.tp).toBe(1);
    });
  });

  it('gives a stop-out after a banked target only the rest of the move', () => {
    // Banked TP1 (+22) on Monday, the remainder stopped at break-even on
    // Tuesday: the trade's final figure is still 22, so Tuesday adds zero.
    const trade = running({
      targets_hit: 1,
      target_times: [midnight + 3600, null, null],
      result: 'tp1',
      result_pips: 22,
      exit_at: midnight + DAY + 3600,
    });
    expect(buildPeriod([trade], { period: 'day', anchor: MON }).totalPips).toBeCloseTo(22, 6);
    const tue = buildPeriod([trade], { period: 'day', anchor: MON + DAY * 1000 });
    expect(tue.totalPips).toBeCloseTo(0, 6);
    expect(tue.trades).toBe(0);
  });

  it('uses yen pips for a yen cross', () => {
    const trade = running({
      symbol: 'USD/JPY',
      entry: 155.0,
      targets: [155.22, 155.44, 155.66],
      targets_hit: 1,
      target_times: [midnight + 3600, null, null],
    });
    expect(buildPeriod([trade], { period: 'day', anchor: MON }).totalPips).toBeCloseTo(22, 6);
  });

  it('reads a short the right way round', () => {
    const trade = running({
      direction: 'SHORT',
      entry: 1.1,
      targets: [1.0978, 1.0956, 1.0934],
      targets_hit: 1,
      target_times: [midnight + 3600, null, null],
    });
    expect(buildPeriod([trade], { period: 'day', anchor: MON }).totalPips).toBeCloseTo(22, 6);
  });
});

/**
 * 0012 deliberately leaves closed history untimed. These pin that such rows
 * keep behaving exactly as they did, so adding the column cannot silently
 * restate a day or a week this system has already reported.
 */
describe('buildPeriod on rows with no target_times', () => {
  it('credits the whole result to the day the trade closed', () => {
    const r = buildPeriod(
      [row({ result: 'tp2', result_pips: 44, exit_at: midnight + 3600, target_times: null })],
      { period: 'day', anchor: MON },
    );
    expect(r.totalPips).toBeCloseTo(44, 6);
    expect(r.trades).toBe(1);
    expect(r.tp).toBe(1);
  });

  it('ignores a trade that closed before the window', () => {
    const r = buildPeriod(
      [row({ result: 'tp2', result_pips: 44, exit_at: midnight - 3600, target_times: null })],
      { period: 'day', anchor: MON },
    );
    expect(r.trades).toBe(0);
    expect(r.totalPips).toBe(0);
  });
});
