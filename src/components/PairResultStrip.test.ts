/**
 * Grouping stored signals into the per-pair strips the signals page shows.
 *
 * The logic is small but every part of it is a claim a reader will act on:
 * which results count as resolved, which count as wins, and which order the
 * badges appear in. Getting the order backwards would make a recovering run
 * look like a collapsing one.
 */
import { describe, expect, it } from 'vitest';
import type { StoredSignal } from '../hooks/useSignalHistory';
import { summarisePairs } from './PairResultStrip';

const row = (over: Partial<StoredSignal>): StoredSignal =>
  ({
    id: `${over.symbol ?? 'EUR/USD'}|${over.bar_time ?? 0}`,
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '1H',
    bar_time: 0,
    detected_at: 0,
    source: 'candle',
    direction: 'LONG',
    result: 'open',
    result_pips: null,
    targets: null,
    targets_hit: null,
    ...over,
  }) as StoredSignal;

describe('summarisePairs', () => {
  it('groups by pair and sorts the pairs predictably', () => {
    const out = summarisePairs([
      row({ symbol: 'USD/JPY', bar_time: 2 }),
      row({ symbol: 'EUR/USD', bar_time: 1 }),
    ]);
    expect(out.map((p) => p.symbol)).toEqual(['EUR/USD', 'USD/JPY']);
  });

  /**
   * The input arrives newest first, because that is what the history table
   * wants. The strip wants the opposite: read left to right it should be a
   * timeline, so a losing streak that recovered does not look like the
   * reverse.
   */
  it('puts the strip in oldest-first order, whatever order it was given', () => {
    const out = summarisePairs([
      row({ bar_time: 300, result: 'tp3' }),
      row({ bar_time: 100, result: 'sl' }),
      row({ bar_time: 200, result: 'be' }),
    ]);
    expect(out[0]!.recent.map((r) => r.result)).toEqual(['sl', 'be', 'tp3']);
  });

  /**
   * ANY target is a win. A trade that banked tp1 and had the remaining two
   * thirds stopped took money out of the market, and counting it as a loss
   * because the last slice stopped would misdescribe the strategy on the one
   * page a reader uses to judge it.
   */
  it('counts every target as a win, not just the furthest', () => {
    const out = summarisePairs([
      row({ bar_time: 1, result: 'tp1' }),
      row({ bar_time: 2, result: 'tp2' }),
      row({ bar_time: 3, result: 'tp3' }),
      row({ bar_time: 4, result: 'sl' }),
      row({ bar_time: 5, result: 'be' }),
    ]);
    expect(out[0]!.wins).toBe(3);
    expect(out[0]!.resolved).toBe(5);
  });

  /**
   * A trade still running has not said anything yet, and one that aged out
   * of the candle window never will. Neither belongs in a win rate — the
   * first would be a guess and the second an observation nobody made.
   */
  it('leaves open and expired trades out of the resolved count', () => {
    const out = summarisePairs([
      row({ bar_time: 1, result: 'open' }),
      row({ bar_time: 2, result: 'expired' }),
      row({ bar_time: 3, result: 'tp1' }),
    ]);
    expect(out[0]!.resolved).toBe(1);
    expect(out[0]!.wins).toBe(1);
    // They still appear in the strip: "nothing decided" is worth seeing.
    expect(out[0]!.recent).toHaveLength(3);
  });

  it('nets pips only from rows that have one, and says so when none do', () => {
    expect(summarisePairs([row({ bar_time: 1, result: 'open' })])[0]!.netPips).toBeNull();

    const out = summarisePairs([
      row({ bar_time: 1, result: 'tp3', result_pips: 30 }),
      row({ bar_time: 2, result: 'sl', result_pips: -10 }),
      row({ bar_time: 3, result: 'open' }),
    ]);
    expect(out[0]!.netPips).toBe(20);
  });

  it('keeps only the most recent few, and keeps the LAST ones', () => {
    const many = Array.from({ length: 30 }, (_, i) => row({ bar_time: i, result: 'sl' }));
    const out = summarisePairs(many, 12);
    expect(out[0]!.recent).toHaveLength(12);
    expect(out[0]!.recent[0]!.bar_time).toBe(18);
    expect(out[0]!.recent.at(-1)!.bar_time).toBe(29);
    expect(out[0]!.resolved, 'the counts still cover everything').toBe(30);
  });

  describe('a running trade that has banked a target', () => {
    /**
     * Once a target fills, the exit rule records the trade as tp<n>
     * whatever happens to the remainder — a stop on the rest still reads
     * tp1, never sl. So its win/loss question is already answered, and
     * leaving it in "open, unknown" understated the record: a pair could
     * have every trade banked and in profit and still read "0 of 0".
     */
    it('counts as both decided and a win', () => {
      const [p] = summarisePairs([
        row({ result: 'open', targets_hit: 1, banked_pips: 7 }),
        row({ bar_time: 1, result: 'sl', result_pips: -20 }),
      ]);
      expect(p!.resolved).toBe(2);
      expect(p!.wins).toBe(1);
    });

    it('contributes its banked pips, not its unrealised ones', () => {
      const [p] = summarisePairs([row({ result: 'open', targets_hit: 2, banked_pips: 12.5 })]);
      expect(p!.netPips).toBeCloseTo(12.5, 6);
    });

    it('is not counted twice once it closes', () => {
      // result_pips on a closed trade already includes what was banked on
      // the way. Adding banked_pips as well would inflate every
      // scaled-out trade.
      const [p] = summarisePairs([
        row({ result: 'tp2', result_pips: 25, targets_hit: 2, banked_pips: 12.5 }),
      ]);
      expect(p!.netPips).toBeCloseTo(25, 6);
      expect(p!.wins).toBe(1);
      expect(p!.resolved).toBe(1);
    });

    it('leaves a trade with nothing banked undecided', () => {
      const [p] = summarisePairs([row({ result: 'open', targets_hit: 0, banked_pips: null })]);
      expect(p!.resolved).toBe(0);
      expect(p!.wins).toBe(0);
      expect(p!.netPips).toBeNull();
    });
  });
});
