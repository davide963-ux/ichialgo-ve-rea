/**
 * The exit, bar by bar — including the break-even move.
 *
 * `stepExit` is the single place that decides whether a bar ended a trade, and
 * it is called from three: the detector (which must know when a pair is free
 * again), the backtest, and the live scanner resolving stored trades. A
 * second opinion anywhere would put the published result and the stored
 * history in disagreement, which this project has already done once.
 *
 * The tests below are mostly about ambiguity, because that is where a
 * backtest lies: what a candle does NOT tell you is the order its high and
 * low arrived in, and every rule here resolves that ignorance against the
 * trade rather than for it.
 */
import { describe, expect, it } from 'vitest';
import type { Candle } from '../marketData/types';
import { openExit, stepExit, type ExitRules } from './signalTicket';

const bar = (o: number, h: number, l: number, c: number): Candle => ({
  time: 0,
  open: o,
  high: h,
  low: l,
  close: c,
  volume: null,
  complete: true,
});

/**
 * A long: entry 100, stop 90. Three targets at 110 / 120 / 130, a third of
 * the position at each. Break-even arms at 105 and moves the stop to 101 —
 * one unit the PROFITABLE side of the entry, not onto it.
 *
 * That one unit matters because a stop resting exactly on the entry gives
 * the spread back every time it is hit, and this strategy scratches most of
 * the trades it touches.
 */
const LONG: ExitRules = {
  direction: 'LONG',
  entry: 100,
  stop: 90,
  targets: [110, 120, 130],
  fractions: [1 / 3, 1 / 3, 1 / 3],
  breakEven: { trigger: 105, stop: 101 },
};
/** The mirror image, so nothing can be right for longs only. */
const SHORT: ExitRules = {
  direction: 'SHORT',
  entry: 100,
  stop: 110,
  targets: [90, 80, 70],
  fractions: [1 / 3, 1 / 3, 1 / 3],
  breakEven: { trigger: 95, stop: 99 },
};

describe('scaling out of three targets', () => {
  it('fills one target at a time, and is not finished until the last', () => {
    let state = openExit(LONG);

    const first = stepExit(bar(100, 110, 99, 108), LONG, state);
    expect(first.fills.map((f) => f.at)).toEqual(['tp1']);
    expect(first.fills[0]!.price).toBe(110);
    expect(first.fills[0]!.fraction).toBeCloseTo(1 / 3, 9);
    expect(first.done, 'two thirds are still in the market').toBe(false);
    state = first.state;

    const second = stepExit(bar(110, 120, 109, 119), LONG, state);
    expect(second.fills.map((f) => f.at)).toEqual(['tp2']);
    expect(second.done).toBe(false);
    state = second.state;

    const last = stepExit(bar(119, 130, 118, 129), LONG, state);
    expect(last.fills.map((f) => f.at)).toEqual(['tp3']);
    expect(last.done, 'nothing left in the market').toBe(true);
  });

  /**
   * Not a guess about intrabar order — arithmetic. Price cannot trade at 130
   * without having traded at 110 and 120 on the way, so all three fill.
   */
  it('fills every target a single bar traded through', () => {
    const run = stepExit(bar(100, 131, 99, 129), LONG, openExit(LONG));
    expect(run.fills.map((f) => f.at)).toEqual(['tp1', 'tp2', 'tp3']);
    expect(run.done).toBe(true);
    expect(run.fills.reduce((a, f) => a + f.fraction, 0)).toBeCloseTo(1, 9);
  });

  /**
   * THE RULE THAT KEEPS THE WHOLE THING HONEST, now with more to take.
   *
   * A bar reaching both a target and the stop is read as the stop, for the
   * WHOLE remaining position. "The first target filled and then the rest
   * stopped" is a story about the order of a high and a low, and a candle
   * does not tell one. Believing it would invent a winner on exactly the
   * bars where inventing one pays most.
   */
  it('gives a bar that reaches both the stop and a target to the stop', () => {
    const whipsaw = stepExit(bar(100, 131, 89, 95), LONG, openExit(LONG));
    expect(whipsaw.fills.map((f) => f.at)).toEqual(['sl']);
    expect(whipsaw.fills[0]!.price).toBe(90);
    expect(whipsaw.fills[0]!.fraction, 'the entire position').toBeCloseTo(1, 9);
    expect(whipsaw.done).toBe(true);
  });

  /**
   * The case the three targets exist for: it went your way, banked a third,
   * then came back. The stop takes the REMAINING two thirds, not the whole
   * position — the first third is already out, in profit, and nothing later
   * can reach back and undo it.
   */
  it('stops only what is left after a target has banked', () => {
    const afterTp1 = stepExit(bar(100, 110, 99, 108), LONG, openExit(LONG)).state;
    const stopped = stepExit(bar(108, 109, 89, 91), LONG, afterTp1);

    expect(stopped.fills.map((f) => f.at)).toEqual(['sl']);
    expect(stopped.fills[0]!.fraction, 'two thirds remained').toBeCloseTo(2 / 3, 9);
    expect(stopped.done).toBe(true);
  });

  it('is the mirror image for a short', () => {
    const first = stepExit(bar(100, 101, 90, 92), SHORT, openExit(SHORT));
    expect(first.fills.map((f) => f.at)).toEqual(['tp1']);
    expect(first.done).toBe(false);

    const rest = stepExit(bar(92, 111, 91, 105), SHORT, first.state);
    expect(rest.fills.map((f) => f.at)).toEqual(['sl']);
    expect(rest.fills[0]!.fraction).toBeCloseTo(2 / 3, 9);
  });

  it('works with a single target, which is what the retired rule was', () => {
    const one: ExitRules = { ...LONG, targets: [120], fractions: [1] };
    const out = stepExit(bar(100, 121, 99, 120), one, openExit(one));
    expect(out.fills.map((f) => f.at)).toEqual(['tp1']);
    expect(out.fills[0]!.fraction).toBe(1);
    expect(out.done).toBe(true);
  });
});

describe('stepExit without the break-even rule', () => {
  const plain: ExitRules = { ...LONG, breakEven: null };

  it('stops out, takes profit, or does neither', () => {
    expect(stepExit(bar(100, 101, 89, 100), plain, openExit(plain)).fills[0]!.at).toBe('sl');
    expect(stepExit(bar(100, 111, 99, 110), plain, openExit(plain)).fills[0]!.at).toBe('tp1');
    expect(stepExit(bar(100, 104, 95, 102), plain, openExit(plain)).fills).toEqual([]);
  });
});

describe('the break-even move', () => {
  it('does not arm until the trigger price actually trades', () => {
    const near = stepExit(bar(100, 104.99, 99, 104), LONG, openExit(LONG));
    expect(near.state.movedToBreakEven).toBe(false);
    expect(near.state.stop).toBe(90);

    const hit = stepExit(bar(100, 105, 99, 104), LONG, openExit(LONG));
    expect(hit.fills).toEqual([]);
    expect(hit.state.movedToBreakEven).toBe(true);
    // 101, not 100: the stop locks in a profit rather than landing on entry.
    expect(hit.state.stop).toBe(101);
  });

  /**
   * The reason the destination is not the entry. A scratch has to end up on
   * the right side of the spread, or a rule that scratches most of its
   * trades pays the spread most of the time for nothing.
   */
  it('locks the stop the profitable side of the entry, both directions', () => {
    expect(stepExit(bar(100, 105, 99, 104), LONG, openExit(LONG)).state.stop).toBeGreaterThan(LONG.entry);
    expect(stepExit(bar(100, 101, 95, 96), SHORT, openExit(SHORT)).state.stop).toBeLessThan(SHORT.entry);
  });

  /**
   * A bar that trades up to the trigger and down through the original stop
   * both arms break-even and hits the stop. The candle cannot say which came
   * first, so the trigger bar is still resolved against the ORIGINAL stop and
   * the move applies from the next bar. Every measured benefit of break-even
   * is therefore an understatement rather than a flattering number.
   */
  it('still books the full loss on a bar that reaches both the trigger and the stop', () => {
    const out = stepExit(bar(100, 106, 89, 95), LONG, openExit(LONG));
    expect(out.fills[0]!.at).toBe('sl');
    expect(out.fills[0]!.price).toBe(90);
    expect(out.state.movedToBreakEven).toBe(false);
  });

  it('exits at the locked price, labelled apart from a real stop-out', () => {
    const armed = stepExit(bar(100, 105, 99, 104), LONG, openExit(LONG)).state;
    const back = stepExit(bar(104, 104, 101, 102), LONG, armed);
    expect(back.fills[0]!.at).toBe('be');
    expect(back.fills[0]!.price).toBe(101);
    expect(back.done).toBe(true);
  });

  /**
   * The cost of locking a profit rather than the entry: the stop now sits
   * ABOVE the entry for a long, so a dip to the entry — which a break-even
   * stop would have survived — takes the trade out.
   */
  it('is reached by a dip that a stop on the entry would have survived', () => {
    const armed = stepExit(bar(100, 105, 99, 104), LONG, openExit(LONG)).state;
    const dip = stepExit(bar(104, 104, 100.5, 103), LONG, armed);
    expect(dip.fills[0]!.at).toBe('be');
    expect(dip.fills[0]!.price).toBe(101);
  });

  it('never reports a break-even exit as a stop-out', () => {
    const armed = stepExit(bar(100, 105, 99, 104), LONG, openExit(LONG)).state;
    const crash = stepExit(bar(104, 104, 50, 60), LONG, armed);
    expect(crash.fills[0]!.at).toBe('be');
    expect(crash.fills[0]!.price).toBe(101);
  });

  it('never moves the stop back down once it has moved up', () => {
    let state = openExit(LONG);
    state = stepExit(bar(100, 105, 99, 104), LONG, state).state;
    for (const b of [bar(104, 106, 102, 103), bar(103, 109, 101.5, 108)]) {
      state = stepExit(b, LONG, state).state;
      expect(state.stop).toBe(101);
      expect(state.movedToBreakEven).toBe(true);
    }
  });

  /** A target is still a target once the stop has moved. */
  it('lets the targets keep filling after the stop has moved', () => {
    const armed = stepExit(bar(100, 105, 99, 104), LONG, openExit(LONG)).state;
    const run = stepExit(bar(104, 110, 103, 109), LONG, armed);
    expect(run.fills.map((f) => f.at)).toEqual(['tp1']);
    expect(run.state.stop, 'and the moved stop survives the fill').toBe(101);
  });

  it('is off entirely when the rule is null', () => {
    const off: ExitRules = { ...LONG, breakEven: null };
    const state = stepExit(bar(100, 109, 99, 108), off, openExit(off)).state;
    expect(state.movedToBreakEven).toBe(false);
    expect(state.stop).toBe(90);
  });
});
