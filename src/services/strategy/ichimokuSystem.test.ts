/**
 * The Ichimoku system.
 *
 * These tests are written against the ARTICLE, not against the code: each one
 * names a condition OANDA states and checks it holds for every signal the
 * detector produces on 5000 real bars. That is the only way to know the
 * implementation matches the source rather than matching itself.
 *
 * The first test is about what the strategy is NOT allowed to depend on.
 * "Pure Ichimoku" is a claim that rots silently — someone adds a volatility
 * floor under a stop and nothing fails — so it is checked mechanically.
 */
import { describe, expect, it } from 'vitest';
import { ICHIMOKU } from '../../config/ichimokuStrategy';
import { kumoSide } from '../../lib/indicators';
import type { Candle } from '../marketData/types';
import { ichimokuContext, minBarsFor } from './ichimokuBars';
import { analyseIchimoku, ichimokuSignalId, minBars, rangeOver } from './ichimokuSystem';
import { openExit, stepExit } from './signalTicket';
import eurusd from '../../../fixtures/market/EURUSD_1H.csv?raw';
import gbpusd from '../../../fixtures/market/GBPUSD_1H.csv?raw';
import usdjpy from '../../../fixtures/market/USDJPY_1H.csv?raw';
import systemSrc from './ichimokuSystem.ts?raw';
import configSrc from '../../config/ichimokuStrategy.ts?raw';
import barsSrc from './ichimokuBars.ts?raw';
import zonesSrc from './cloudZones.ts?raw';
import ticketSrc from './signalTicket.ts?raw';
import planSrc from './tradePlan.ts?raw';

const parseCsv = (csv: string): Candle[] =>
  csv
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => {
      const [t, o, h, l, c] = line.split(',').map(Number);
      return { time: t!, open: o!, high: h!, low: l!, close: c!, volume: null, complete: true };
    });

const PAIRS = [
  [eurusd, 'EUR/USD'],
  [gbpusd, 'GBP/USD'],
  [usdjpy, 'USD/JPY'],
] as const;

describe('purity', () => {
  /**
   * A stop floor in an average true range, or a trend filter on a moving
   * average, would both work fine and both break the promise. OANDA's own
   * article closes by recommending the Cloud be paired with RSI or
   * Stochastic — a reasonable suggestion, and exactly the kind of thing that
   * arrives one day as a small addition. It would fail this.
   */
  it('contains no EMA and no ATR, in any strategy file', () => {
    for (const [name, src] of [
      ['ichimokuSystem.ts', systemSrc],
      ['ichimokuStrategy.ts', configSrc],
      ['ichimokuBars.ts', barsSrc],
      ['cloudZones.ts', zonesSrc],
      ['signalTicket.ts', ticketSrc],
      ['tradePlan.ts', planSrc],
    ] as const) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, `${name} must not use an EMA`).not.toMatch(/\bema\b/i);
      expect(code, `${name} must not use an ATR`).not.toMatch(/\batr\b/i);
    }
  });
});

describe('rangeOver', () => {
  it('is the high-low span of the window, and null before it is full', () => {
    const c = (h: number, l: number): Candle => ({ time: 0, open: h, high: h, low: l, close: h, volume: null, complete: true });
    const bars = [c(3, 1), c(5, 2), c(4, 0)];
    expect(rangeOver(bars, 3)).toEqual([null, null, 5]);
    expect(rangeOver(bars, 2)).toEqual([null, 4, 5]);
  });
});

describe('minBars', () => {
  /**
   * 78, not 104: the cloud in effect is the binding constraint and the range
   * window is already satisfied long before it. The second assertion is the
   * one that matters — the guard must agree with the first bar the detector
   * will actually answer for, or truncating a series changes the result for
   * reasons unrelated to causality.
   */
  it('waits exactly as long as the cloud in effect requires', () => {
    expect(minBars()).toBe(minBarsFor(ICHIMOKU.rangePeriod));
    expect(minBars()).toBe(78);

    const candles = parseCsv(eurusd);
    const ctx = ichimokuContext(candles, 'EUR/USD', ICHIMOKU.rangePeriod);
    const first = candles.findIndex((_, i) => ctx.at(i) !== null);
    expect(first, 'the guard must not reject bars the detector can analyse').toBe(minBars() - 1);
  });

  it('reports nothing before then', () => {
    const out = analyseIchimoku(parseCsv(eurusd).slice(0, minBars() - 1), 'EUR/USD', '1H');
    expect(out.reason).toBe('not-enough-bars');
    expect(out.signals).toEqual([]);
  });
});

for (const [csv, symbol] of PAIRS) {
  describe(`the system on real ${symbol} candles`, () => {
    const candles = parseCsv(csv);
    const ctx = ichimokuContext(candles, symbol, ICHIMOKU.rangePeriod);
    const index = new Map(candles.map((c, i) => [c.time, i]));
    const { signals } = analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0);
    const breakouts = signals.filter((s) => s.entryType === 'breakout');
    const pullbacks = signals.filter((s) => s.entryType === 'pullback');

    it('produces both entries, and not on every bar', () => {
      expect(breakouts.length, 'breakouts').toBeGreaterThan(0);
      expect(pullbacks.length, 'pullbacks').toBeGreaterThan(10);
      const rate = signals.length / candles.length;
      expect(rate, `${signals.length} signals in ${candles.length} bars`).toBeLessThan(0.2);
    });

    /** "Price above the Cloud" / "Price below the Cloud". */
    it('only fires with price clear of the Kumo, on the correct side', () => {
      for (const s of signals) {
        const i = index.get(s.barTime)!;
        const side = kumoSide(ctx.series, i, candles[i]!.close);
        expect(side, `${s.id} fired inside the cloud`).not.toBe('inside');
        expect(s.direction).toBe(side === 'above' ? 'LONG' : 'SHORT');
        expect(s.kumo).toBe(side);
      }
    });

    /**
     * OANDA compares Chikou with "its prior 26-period price" — that bar's
     * CLOSE. A stricter test against the whole bar's range is a different
     * rule, and using it here would quietly change the strategy.
     */
    it('validates every signal with Chikou against the prior 26-period close', () => {
      for (const s of signals) {
        const i = index.get(s.barTime)!;
        const back = candles[i - 26];
        if (!back) continue;
        if (s.direction === 'LONG') expect(candles[i]!.close).toBeGreaterThan(back.close);
        else expect(candles[i]!.close).toBeLessThan(back.close);
      }
    });

    describe('entry A: the Kumo breakout', () => {
      /** "Cloud is turning bullish (Span A crossing above span B)". */
      it('requires the cloud 26 bars ahead to agree', () => {
        for (const s of breakouts) {
          expect(s.senkouAheadA).not.toBeNull();
          if (s.direction === 'LONG') expect(s.senkouAheadA!).toBeGreaterThan(s.senkouAheadB!);
          else expect(s.senkouAheadA!).toBeLessThan(s.senkouAheadB!);
        }
      });

      /**
       * A break is a TRANSITION, not a state. Price that has sat above the
       * cloud for fifty bars has not "broken above" it, and testing the state
       * instead would fire continuously through every trend.
       */
      it('fires on a crossing, never on a pair that is simply trending', () => {
        for (const s of breakouts) {
          const i = index.get(s.barTime)!;
          const detail = s.checks.find((c) => c.label.startsWith('Price broke'))!.detail;
          const barsAgo = /^(\d+) bars? ago/.exec(detail)?.[1];
          const at = barsAgo === undefined ? i : i - Number(barsAgo);
          const before = ctx.at(at - 1);
          const after = ctx.at(at);
          expect(after!.side, `${s.id} did not change side at its break bar`).not.toBe(before!.side);
        }
      });

      /** The behaviour both of OANDA's worked examples show. */
      it('lets the span twist arrive after the break', () => {
        const later = breakouts.filter((s) => /\d+ bars? ago/.test(s.checks[0]!.detail));
        expect(later.length, 'the two-stage case must actually occur').toBeGreaterThan(0);
      });

      /** "...through a thick Cloud are considered more significant." */
      it('grades cloud thickness without gating on it', () => {
        for (const s of breakouts) {
          expect(s.checks.find((c) => c.label.includes('thick'))!.required).toBe(false);
        }
      });

      /**
       * A breakout bets price has LEFT the zone, so its stop belongs beyond
       * the far edge. A stop inside the cloud would be taken out by the cloud
       * the trade just crossed.
       */
      it('stops beyond the far cloud edge', () => {
        for (const s of breakouts) {
          const far = s.direction === 'LONG' ? Math.min(s.senkouA, s.senkouB) : Math.max(s.senkouA, s.senkouB);
          expect(s.stopLevel).toBeCloseTo(far, 10);
          if (s.direction === 'LONG') expect(s.stop).toBeLessThan(s.stopLevel);
          else expect(s.stop).toBeGreaterThan(s.stopLevel);
        }
      });
    });

    describe('entry B: the Tenkan/Kijun pullback', () => {
      /** "Tenkan-sen (Conversion line) is above Kijun-sen (Base line)." */
      it('requires Tenkan on the trade’s side of Kijun', () => {
        for (const s of pullbacks) {
          expect(s.tenkan).not.toBeNull();
          if (s.direction === 'LONG') expect(s.tenkan!).toBeGreaterThan(s.kijun);
          else expect(s.tenkan!).toBeLessThan(s.kijun);
        }
      });

      /** "Price closes above Kijun-sen with a bullish candlestick." */
      it('fires only on a close through Kijun, on a candle of the trade’s colour', () => {
        for (const s of pullbacks) {
          const bar = candles[index.get(s.barTime)!]!;
          expect(s.entry).toBe(bar.close);
          if (s.direction === 'LONG') {
            expect(bar.close).toBeGreaterThan(s.kijun);
            expect(bar.close).toBeGreaterThan(bar.open);
          } else {
            expect(bar.close).toBeLessThan(s.kijun);
            expect(bar.close).toBeLessThan(bar.open);
          }
        }
      });

      /**
       * "Pullback touches or dips slightly below Tenkan-sen or Kijun-sen."
       * The touch is usually on an earlier bar than the confirming close —
       * the article's USD/JPY example has hours between — and with
       * `pullbackSameBar` on it may be the confirming bar itself.
       */
      it('has a real pullback to a line behind every signal', () => {
        for (const s of pullbacks) {
          const i = index.get(s.barTime)!;
          const long = s.direction === 'LONG';
          let touched = false;
          for (let j = ICHIMOKU.pullbackSameBar ? i : i - 1; j >= Math.max(1, i - ICHIMOKU.confirmWithinBars); j--) {
            const f = ctx.at(j);
            if (!f) continue;
            const line = f.tenkan === null ? f.kijun : long ? Math.max(f.tenkan, f.kijun) : Math.min(f.tenkan, f.kijun);
            if (long ? f.bar.low <= line : f.bar.high >= line) {
              touched = true;
              break;
            }
          }
          expect(touched, `${s.id} fired with no pullback behind it`).toBe(true);
        }
      });

      /**
       * A pullback bets the base line holds. If it does not, the reason for
       * the trade is gone — so that is where the stop belongs, and it makes
       * the pullback's risk much smaller than a breakout's.
       */
      it('stops beyond Kijun-sen, and risks less than a breakout does', () => {
        for (const s of pullbacks) {
          expect(s.stopLevel).toBeCloseTo(s.kijun, 10);
          if (s.direction === 'LONG') expect(s.stop).toBeLessThan(s.kijun);
          else expect(s.stop).toBeGreaterThan(s.kijun);
        }
      });
    });

    it('gives every signal a stable, unique id and a usable ticket', () => {
      const ids = new Set(signals.map((s) => s.id));
      expect(ids.size).toBe(signals.length);
      for (const s of signals) {
        expect(s.id).toBe(ichimokuSignalId(symbol, '1H', s.barTime));
        expect(s.stopPips).toBeGreaterThan(0);
        expect(Math.abs(s.target - s.entry) / Math.abs(s.entry - s.stop)).toBeCloseTo(ICHIMOKU.rewardMultiple, 9);
        if (s.direction === 'LONG') {
          expect(s.stop).toBeLessThan(s.entry);
          expect(s.target).toBeGreaterThan(s.entry);
        } else {
          expect(s.stop).toBeGreaterThan(s.entry);
          expect(s.target).toBeLessThan(s.entry);
        }
        // Every required check passed, or the signal would not exist.
        for (const c of s.checks) if (c.required) expect(c.pass, `${s.id}: ${c.label}`).toBe(true);
      }
    });

    it('reports signals in chronological order, one per bar', () => {
      const times = signals.map((s) => s.barTime);
      expect([...times].sort((a, b) => a - b)).toEqual(times);
      expect(new Set(times).size).toBe(times.length);
    });

    /**
     * THE TEST EVERYTHING ELSE RESTS ON. A rule that reads bars it could not
     * have seen prints an edge that does not exist, and nothing downstream
     * can detect it — the backtest and its confidence interval are both
     * computed faithfully from a fiction.
     */
    it('reads no bar it could not have seen', () => {
      const cut = Math.floor(candles.length * 0.6);
      const part = analyseIchimoku(candles.slice(0, cut), symbol, '1H', ICHIMOKU, 0);
      const safeUntil = candles[cut - 2]!.time;
      const pick = (list: typeof signals) =>
        list.filter((x) => x.barTime <= safeUntil).map((x) => `${x.id}|${x.entryType}|${x.stop}`);
      expect(pick(part.signals).length).toBeGreaterThan(3);
      expect(pick(part.signals)).toEqual(pick(signals));
    });

    it('is deterministic', () => {
      expect(analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0).signals).toEqual(signals);
    });

    it('leaves a usable level on the last bar', () => {
      const { level } = analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0);
      expect(level).not.toBeNull();
      expect(level!.range).toBeGreaterThan(0);
      expect(level!.pending === null || level!.pending === 'breakout' || level!.pending === 'pullback').toBe(true);

      /**
       * `armed` means "able to take a setup", which now needs TWO things to
       * be true: not already in a setup, and not already in a trade. They
       * are three views of one state and must not disagree — a pair shown as
       * armed while it is holding a position is the exact confusion this
       * rule exists to remove.
       */
      expect(level!.armed).toBe(level!.pending === null && level!.openTrade === null);

      // A pair cannot be waiting for a setup and holding a trade at once.
      if (level!.openTrade !== null) expect(level!.pending).toBeNull();
    });
  });
}

describe('the Chikou filter on the pullback', () => {
  const candles = parseCsv(eurusd);

  /**
   * The article attaches the filter to the breakout and separately says the
   * four approaches work together. Applying it to the pullback as well is the
   * work-together reading; turning it off is the literal one.
   *
   * WHAT THIS TEST USED TO CLAIM, AND WHY IT WAS WRONG
   * ─────────────────────────────────────────────────
   * It asserted the filter could only ever REMOVE pullbacks — the definition
   * of a filter. That stopped being true the moment one trade per pair
   * became a rule. Admitting an extra pullback now OCCUPIES the pair, which
   * suppresses whatever would have fired during that trade; refusing one
   * leaves the pair free to take something later. So turning the filter off
   * both adds and removes signals (on these bars: two of each), and no
   * ordering of the counts is guaranteed.
   *
   * What IS guaranteed is what the flag means on each signal, which is what
   * it is safe to assert.
   */
  it('makes Chikou a requirement on the pullback, or does not', () => {
    const both = analyseIchimoku(candles, 'EUR/USD', '1H', { ...ICHIMOKU, chikouFiltersPullback: true }, 0);
    const literal = analyseIchimoku(candles, 'EUR/USD', '1H', { ...ICHIMOKU, chikouFiltersPullback: false }, 0);

    const p = (r: typeof both) => r.signals.filter((s) => s.entryType === 'pullback');
    expect(p(both).length).toBeGreaterThan(10);
    expect(p(literal).length).toBeGreaterThan(10);

    // The two are genuinely different signal sets, not the same one twice.
    const bothIds = new Set(both.signals.map((s) => s.id));
    expect(literal.signals.some((s) => !bothIds.has(s.id))).toBe(true);

    for (const s of p(both)) {
      const c = s.checks.find((x) => x.label.includes('Chikou'))!;
      expect(c.required).toBe(true);
      expect(c.pass).toBe(true);
    }
    for (const s of p(literal)) {
      expect(s.checks.find((x) => x.label.includes('Chikou'))!.required).toBe(false);
    }
  });
});

describe('the waiting windows', () => {
  const candles = parseCsv(eurusd);
  const run = (over: Partial<typeof ICHIMOKU>) =>
    analyseIchimoku(candles, 'EUR/USD', '1H', { ...ICHIMOKU, ...over }, 0);
  const wide = run({});

  /**
   * Both windows are OURS. The article sets no limit on how long a setup may
   * wait for its second event, and the shape of its own examples — hours
   * between the USD/JPY dip and its confirming close — is why a limit has to
   * exist at all.
   *
   * NO KNOB IS A FILTER ANY MORE, AND THAT IS THE POINT OF THIS BLOCK
   * ────────────────────────────────────────────────────────────────
   * These tests used to assert that tightening a window could only remove
   * signals. One trade per pair ended that: every rule that changes WHICH
   * signals fire also changes WHEN the pair is occupied, and an occupied
   * pair is silent. Suppress one signal and the pair stays free for a
   * different one later; admit one and it blocks whatever came next.
   *
   * So tightening either window both adds and removes — on these bars,
   * confirm=0 (same-bar pullbacks only) adds 10 and loses 18, twist=3 adds
   * 11 and loses 13. confirm=1 no longer bites: with same-bar confirmation on, a
   * pullback that would confirm one bar later is rarely the one that counts. Asserting a
   * direction would be asserting something untrue, and the useful property
   * is the one below: the result still depends on the rule rather than on a
   * filter applied afterwards.
   */
  it('change the signal set rather than merely trimming it', () => {
    const wideIds = new Set(wide.signals.map((s) => s.id));
    for (const over of [{ confirmWithinBars: 0 }, { twistWithinBars: 3 }]) {
      const tight = run(over);
      const added = tight.signals.filter((x) => !wideIds.has(x.id));
      const lost = wide.signals.filter((x) => !new Set(tight.signals.map((y) => y.id)).has(x.id));
      expect(added.length, `${JSON.stringify(over)} added nothing`).toBeGreaterThan(0);
      expect(lost.length, `${JSON.stringify(over)} lost nothing`).toBeGreaterThan(0);
    }
  });

  /**
   * THE CONFIRMATION WINDOW STILL IMPOSES NO OPINION. Measured on these
   * bars, the close that confirms a pullback arrives on the VERY NEXT bar in
   * the overwhelming majority of cases and the longest wait seen on any pair
   * is 6 bars, so at 26 the bound never binds: it is a guard against a stale
   * setup, not a tuning knob. Identical output at 26, 12 and 7 is what that
   * claim looks like as an assertion.
   */
  it('the confirmation window never binds at its configured value', () => {
    expect(ICHIMOKU.confirmWithinBars).toBe(26);
    for (const n of [26, 12, 7]) expect(run({ confirmWithinBars: n }).signals).toEqual(wide.signals);
  });

  /**
   * Where the targets sit is not a window, but it belongs here because it is
   * the clearest demonstration that configuration RE-RUNS the detector
   * rather than filtering its output. Nearer targets finish trades sooner,
   * which frees the pair sooner, which lets it take more of them — and
   * further ones do the reverse, from identical candles. No filter applied
   * to a finished list can ADD a signal.
   */
  it('nearer targets free the pair sooner, so the detector finds more', () => {
    const near = run({ targetMultiples: [0.5, 1, 1.5], rewardMultiple: 1.5 });
    const far = run({ targetMultiples: [2, 4, 6], rewardMultiple: 6 });
    expect(near.signals.length).toBeGreaterThan(wide.signals.length);
    expect(far.signals.length).toBeLessThan(wide.signals.length);
  });
});

/**
 * ONE TRADE PER PAIR.
 *
 * A signal is an instruction to open a trade, and while that trade is
 * running another signal on the same pair is not a second opportunity — it
 * is the same money, already committed. The detector therefore goes quiet
 * from the bar a signal fires until price touches its stop or its target.
 *
 * This lives in the detector so that every caller inherits it. Before, the
 * backtest enforced it and the live scanner did not, so one pair could hold
 * eight simultaneous open trades in the stored history while the backtest
 * reported one — two systems measuring different strategies with nothing
 * saying which was right.
 */
describe('one trade per pair', () => {
  for (const [csv, symbol] of PAIRS) {
    describe(symbol, () => {
      const candles = parseCsv(csv);
      const { signals } = analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0);
      const index = new Map(candles.map((c, i) => [c.time, i]));

      /**
       * The bar that decides a signal.
       *
       * It walks with `stepExit`, the same primitive the detector and the
       * backtest use, rather than re-deriving "did this bar hit the stop".
       * That is deliberate: this test is about OVERLAP — never two positions
       * at once — and a second hand-written copy of the exit rule would drift
       * from the real one and start failing for the wrong reason. The exit
       * rule has its own tests; this one borrows it.
       *
       * It matters more now that the stop MOVES. A break-even exit ends the
       * trade earlier than the original stop would have, so a helper that
       * only knew about the opening levels would think a pair was still
       * committed long after it was free.
       */
      const resolvedAt = (s: (typeof signals)[number]): number | null => {
        const from = index.get(s.barTime)!;
        const rules = {
          direction: s.direction,
          entry: s.entry,
          stop: s.stop,
          targets: s.targets,
          fractions: ICHIMOKU.targetFractions,
          breakEven:
            s.breakEven !== null && s.breakEvenStop !== null
              ? { trigger: s.breakEven, stop: s.breakEvenStop }
              : null,
        };
        let state = openExit(rules);
        for (let i = from + 1; i < candles.length; i++) {
          const stepped = stepExit(candles[i]!, rules, state);
          state = stepped.state;
          // FLAT, not "first target banked": a partly scaled-out trade still
          // has money in the market and still holds the pair.
          if (stepped.done) return i;
        }
        return null;
      };

      it('never signals again before the one in flight hits its stop or target', () => {
        expect(signals.length).toBeGreaterThan(20);
        for (let n = 1; n < signals.length; n++) {
          const prev = signals[n - 1]!;
          const next = signals[n]!;
          const decided = resolvedAt(prev);
          expect(decided, `${prev.id} never resolved, yet ${next.id} followed it`).not.toBeNull();
          // The resolving bar may itself start the next trade, which is what
          // the backtest's `entryTime >= exitTime` allows; anything earlier
          // would be two positions open at once.
          expect(
            index.get(next.barTime)!,
            `${next.id} opened while ${prev.id} was still running`,
          ).toBeGreaterThanOrEqual(decided!);
        }
      });

      /**
       * The last signal may still be running, and if it is, the level has to
       * say so — that is what tells the dashboard why a pair has gone quiet.
       */
      it('reports the trade it is holding on the last bar, or none', () => {
        const { level } = analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0);
        const last = signals.at(-1)!;
        const stillRunning = resolvedAt(last) === null;

        if (stillRunning) {
          expect(level!.openTrade, 'a running trade must be reported').not.toBeNull();
          expect(level!.openTrade!.barTime).toBe(last.barTime);
          expect(level!.openTrade!.targets).toEqual(last.targets);
          expect(level!.armed).toBe(false);

          /**
           * The stop reported is the one WORKING, which is the entry once
           * break-even has armed — not the level the trade opened with.
           * Showing the original would overstate the live risk, which is the
           * number a reader is most likely to act on.
           */
          if (level!.openTrade!.movedToBreakEven) {
            expect(level!.openTrade!.stop).toBeCloseTo(last.breakEvenStop!, 10);
          } else {
            expect(level!.openTrade!.stop).toBeCloseTo(last.stop, 10);
          }
        } else {
          expect(level!.openTrade).toBeNull();
        }
      });
    });
  }

  /**
   * The aggregate the per-pair structural tests cannot make: pooled over
   * every pair, a pullback risks less than a breakout, because Kijun sits
   * nearer the price than the far edge of the cloud does. It is a TENDENCY,
   * not a law — on GBP/USD the two are within a pip of each other — so it is
   * asserted on the pool rather than pair by pair, where it would be a
   * coincidence masquerading as a rule.
   */
  it('risks less on a pullback than on a breakout, pooled across pairs', () => {
    const stops = { pullback: [] as number[], breakout: [] as number[], retest: [] as number[] };
    for (const [csv, symbol] of PAIRS) {
      for (const s of analyseIchimoku(parseCsv(csv), symbol, '1H', ICHIMOKU, 0).signals) {
        stops[s.entryType].push(s.stopPips);
      }
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(stops.pullback.length).toBeGreaterThan(50);
    expect(stops.breakout.length).toBeGreaterThan(50);
    expect(mean(stops.pullback)).toBeLessThan(mean(stops.breakout));
  });
});

/**
 * THE CUTOFF: bars before it are history, not opportunities.
 *
 * The stored signals were wiped so the history could restart with nothing
 * open. That restart is only real if the detector stops re-deriving trades
 * from bars that predate it — otherwise the next run hands back a position
 * opened last week and the pair starts the new history already busy.
 *
 * The bars are still needed: Ichimoku at the cutoff is drawn from the 78
 * before it. So they feed the indicators and nothing else.
 */
describe('the trade-from cutoff', () => {
  const candles = parseCsv(eurusd);
  const all = analyseIchimoku(candles, 'EUR/USD', '1H', ICHIMOKU, 0);

  /** Two thirds of the way in, so there is plenty on both sides. */
  const cut = candles[Math.floor(candles.length * 0.66)]!.time;
  const after = analyseIchimoku(candles, 'EUR/USD', '1H', { ...ICHIMOKU, tradeFrom: cut }, 0);

  it('produces nothing before it', () => {
    expect(after.signals.length).toBeGreaterThan(20);
    for (const s of after.signals) {
      expect(s.barTime, `${s.id} predates the cutoff`).toBeGreaterThanOrEqual(cut);
    }
  });

  /**
   * And nothing is holding the pair when it opens. This is the whole point:
   * the uncut run has a trade running across the cutoff on most samples, and
   * the cut run must not inherit it.
   */
  it('starts with the pair free, not holding a trade from before', () => {
    const first = after.signals[0]!;
    const index = new Map(candles.map((c, i) => [c.time, i]));

    // The first signal of the cut run can only have been armed from bars at
    // or after the cutoff, so nothing before it can have reserved the pair.
    expect(index.get(first.barTime)!).toBeGreaterThanOrEqual(index.get(cut)!);

    // A run that began AT the cutoff with no history at all would agree
    // about the pair being free; it cannot agree about the lines, which is
    // why the bars are still fed in.
    expect(after.ichimoku.kijun[index.get(cut)!]).not.toBeNull();
  });

  /**
   * A cloud break that happened before the cutoff is not ours to take
   * afterwards. If `prevSide` were left stale the first bar after the cutoff
   * would compare against a side from before it and report a transition that
   * did not happen on that bar.
   */
  it('never reports a break that happened before it as one after it', () => {
    const ctx = ichimokuContext(candles, 'EUR/USD', ICHIMOKU.rangePeriod);
    const index = new Map(candles.map((c, i) => [c.time, i]));

    for (const s of after.signals.filter((x) => x.entryType === 'breakout')) {
      const i = index.get(s.barTime)!;
      const detail = s.checks.find((c) => c.label.startsWith('Price broke'))!.detail;
      const barsAgo = /^(\d+) bars? ago/.exec(detail)?.[1];
      const at = barsAgo === undefined ? i : i - Number(barsAgo);
      expect(candles[at]!.time, `${s.id} broke before the cutoff`).toBeGreaterThanOrEqual(cut);
      // And it really was a transition on that bar.
      expect(ctx.at(at)!.side).not.toBe(ctx.at(at - 1)!.side);
    }
  });

  /** Off by default, so the backtest and every measurement are unaffected. */
  it('is off unless asked for', () => {
    expect(ICHIMOKU.tradeFrom).toBeNull();
    expect(analyseIchimoku(candles, 'EUR/USD', '1H', ICHIMOKU, 0).signals).toEqual(all.signals);
  });

  /** A cutoff past the end of the data yields nothing, rather than throwing. */
  it('produces nothing at all when it is in the future', () => {
    const future = analyseIchimoku(
      candles,
      'EUR/USD',
      '1H',
      { ...ICHIMOKU, tradeFrom: candles.at(-1)!.time + 86_400 },
      0,
    );
    expect(future.signals).toEqual([]);
    expect(future.reason).toBe('ok');
    expect(future.level, 'the pair is still watchable, just not tradeable').not.toBeNull();
    expect(future.level!.openTrade).toBeNull();
  });
});

/**
 * The rule-fidelity switches. Each one is a sentence in the sources that the
 * default detector does not enforce; every test proves two things on real
 * bars — the default really does break the sentence (otherwise the switch is
 * decoration), and the switch really does stop it.
 */
describe('rule-fidelity switches', () => {
  const candles = parseCsv(eurusd);
  const SYMBOL = 'EUR/USD';
  const run = (over: Partial<typeof ICHIMOKU>) => analyseIchimoku(candles, SYMBOL, '1H', { ...ICHIMOKU, ...over }, 0);
  const ctx = ichimokuContext(candles, SYMBOL, ICHIMOKU.rangePeriod);
  const indexOf = new Map(candles.map((c, i) => [c.time, i]));
  const touchCheck = (s: { checks: { label: string; detail: string }[] }) => s.checks.find((c) => c.label.startsWith('Pullback reached'))!;
  const barsAgo = (detail: string) => (detail.startsWith('on this bar') ? 0 : Number(/^(\d+) bar/.exec(detail)![1]));

  it('pullbackNeedsCloudColour: "Price above the Cloud (green coloured)"', () => {
    const wrongColour = (s: { direction: string; senkouA: number; senkouB: number }) =>
      s.direction === 'LONG' ? !(s.senkouA > s.senkouB) : !(s.senkouA < s.senkouB);
    const pulls = (over: Partial<typeof ICHIMOKU>) => run(over).signals.filter((s) => s.entryType === 'pullback');
    expect(pulls({ pullbackNeedsCloudColour: false }).some(wrongColour), 'without it, pullbacks over the wrong-coloured cloud').toBe(true);
    const strict = pulls({ pullbackNeedsCloudColour: true });
    expect(strict.length).toBeGreaterThan(0);
    expect(strict.filter(wrongColour)).toEqual([]);
  });

  it('twistMustCross: "Cloud is turning bullish (Span A crossing above span B)"', () => {
    // Since the break, was the leading cloud ever against the trade?
    const crossedSinceBreak = (i: number, long: boolean) => {
      const side = long ? 'above' : 'below';
      for (let j = i; j >= 0; j--) {
        const f = ctx.at(j);
        if (!f || f.side !== side) return false;
        if (f.aheadA !== null && f.aheadB !== null && (long ? !(f.aheadA > f.aheadB) : !(f.aheadA < f.aheadB))) return true;
      }
      return false;
    };
    const ok = (s: { barTime: number; direction: string }) => crossedSinceBreak(indexOf.get(s.barTime)!, s.direction === 'LONG');
    const brk = (over: Partial<typeof ICHIMOKU>) => run(over).signals.filter((s) => s.entryType === 'breakout');
    expect(brk({}).some((s) => !ok(s)), 'default fires on a cloud that was already the trade colour').toBe(true);
    const strict = brk({ twistMustCross: true });
    expect(strict.length).toBeGreaterThan(0);
    expect(strict.filter((s) => !ok(s))).toEqual([]);
  });

  it('maxDipBeyondLine: "touches or dips SLIGHTLY below"', () => {
    const LIMIT = 0.15;
    const tooDeep = (s: Parameters<typeof touchCheck>[0] & { barTime: number; direction: string }) => {
      const t = indexOf.get(s.barTime)! - barsAgo(touchCheck(s).detail);
      const f = ctx.at(t)!;
      return s.direction === 'LONG' ? f.bar.low < f.kijun - LIMIT * f.range : f.bar.high > f.kijun + LIMIT * f.range;
    };
    const pulls = (over: Partial<typeof ICHIMOKU>) => run(over).signals.filter((s) => s.entryType === 'pullback');
    expect(pulls({}).some(tooDeep), 'default accepts a plunge through Kijun as a touch').toBe(true);
    const strict = pulls({ maxDipBeyondLine: LIMIT });
    expect(strict.length).toBeGreaterThan(0);
    expect(strict.filter(tooDeep)).toEqual([]);
  });

  it('pullbackSameBar: one candle can be both the touch and the confirming close', () => {
    const sameBar = (over: Partial<typeof ICHIMOKU>) =>
      run(over).signals.filter((s) => s.entryType === 'pullback' && barsAgo(touchCheck(s).detail) === 0);
    expect(ICHIMOKU.pullbackSameBar, 'live runs with the rule on').toBe(true);
    expect(sameBar({ pullbackSameBar: false }), 'without it, never confirms on the touch bar').toEqual([]);
    const strict = sameBar({ pullbackSameBar: true });
    expect(strict.length).toBeGreaterThan(0);
    for (const s of strict) {
      const f = ctx.at(indexOf.get(s.barTime)!)!;
      const long = s.direction === 'LONG';
      expect(long ? f.bar.low <= (f.tenkan ?? -Infinity) : f.bar.high >= (f.tenkan ?? Infinity)).toBe(true);
      expect(long ? f.bar.close > f.kijun && f.bar.close > f.bar.open : f.bar.close < f.kijun && f.bar.close < f.bar.open).toBe(true);
    }
  });

  it('live has only D (same bar) on', () => {
    expect(ICHIMOKU).toMatchObject({ pullbackNeedsCloudColour: false, pullbackSameBar: true, maxDipBeyondLine: null, twistMustCross: false });
    const explicit = run({ pullbackNeedsCloudColour: false, pullbackSameBar: true, maxDipBeyondLine: null, twistMustCross: false });
    expect(explicit.signals.map((s) => s.id)).toEqual(run({}).signals.map((s) => s.id));
  });
});

/**
 * Entry C, the Kumo retest — HowToTrade's "Ichimoku Cloud Break – Pullback
 * Strategy". Each test is one of its conditions, checked from the OUTSIDE
 * against every retest the detector fires on real bars.
 */
describe('Kumo retest', () => {
  const ON = { ...ICHIMOKU, kumoRetest: true };
  const fired = PAIRS.map(([csv, symbol]) => {
    const candles = parseCsv(csv);
    const ctx = ichimokuContext(candles, symbol, ICHIMOKU.rangePeriod);
    const index = new Map(candles.map((c, i) => [c.time, i]));
    const retests = analyseIchimoku(candles, symbol, '1H', ON, 0).signals.filter((s) => s.entryType === 'retest');
    return { symbol, candles, ctx, index, retests };
  });
  const touchAt = (s: { checks: { label: string; detail: string }[] }, i: number) => {
    const d = s.checks.find((c) => c.label.startsWith('Retest reached'))!.detail;
    return d.startsWith('on this bar') ? i : i - Number(/^(\d+) bar/.exec(d)![1]);
  };

  it('is off in live, and fires nothing while off', () => {
    expect(ICHIMOKU.kumoRetest).toBe(false);
    for (const [csv, symbol] of PAIRS) {
      expect(analyseIchimoku(parseCsv(csv), symbol, '1H', ICHIMOKU, 0).signals.some((s) => s.entryType === 'retest')).toBe(false);
    }
  });

  it('fires on real bars when on', () => {
    expect(fired.reduce((n, p) => n + p.retests.length, 0)).toBeGreaterThan(20);
  });

  it('"pull back to the green Ichimoku Cloud … tests [it] and fails to break it"', () => {
    for (const { ctx, index, retests } of fired) {
      for (const s of retests) {
        const i = index.get(s.barTime)!;
        const t = touchAt(s, i);
        const long = s.direction === 'LONG';
        // price was clear of the cloud on the bar before the touch
        expect(ctx.at(t - 1)!.side, s.id).toBe(long ? 'above' : 'below');
        // the touch reached the cloud
        const ft = ctx.at(t)!;
        const top = Math.max(ft.senkouA, ft.senkouB);
        const bottom = Math.min(ft.senkouA, ft.senkouB);
        expect(long ? ft.bar.low <= top : ft.bar.high >= bottom, s.id).toBe(true);
        // and nothing from the touch to the signal broke the far edge
        for (let j = t; j <= i; j++) {
          const f = ctx.at(j)!;
          const far = long ? Math.min(f.senkouA, f.senkouB) : Math.max(f.senkouA, f.senkouB);
          expect(long ? f.bar.low > far : f.bar.high < far, `${s.id} broke the far edge at ${j}`).toBe(true);
        }
      }
    }
  });

  it('closes back out of a cloud of its own colour, on its own candle, with Chikou clear', () => {
    for (const { ctx, index, retests } of fired) {
      for (const s of retests) {
        const f = ctx.at(index.get(s.barTime)!)!;
        const long = s.direction === 'LONG';
        expect(f.side).toBe(long ? 'above' : 'below');
        expect(long ? f.bar.close > f.bar.open : f.bar.close < f.bar.open).toBe(true);
        expect(long ? f.senkouA > f.senkouB : f.senkouA < f.senkouB).toBe(true);
        expect(long ? f.bar.close > f.back!.close : f.bar.close < f.back!.close).toBe(true);
      }
    }
  });

  it('"a tight stop-loss": just beyond the deepest point of the retest', () => {
    for (const { ctx, index, retests } of fired) {
      for (const s of retests) {
        const i = index.get(s.barTime)!;
        const long = s.direction === 'LONG';
        let extreme = long ? Infinity : -Infinity;
        for (let j = touchAt(s, i); j <= i; j++) {
          const b = ctx.at(j)!.bar;
          extreme = long ? Math.min(extreme, b.low) : Math.max(extreme, b.high);
        }
        const buffer = ctx.at(i)!.range * ICHIMOKU.stopBuffer;
        expect(s.stopLevel).toBeCloseTo(extreme, 10);
        expect(s.stop).toBeCloseTo(long ? extreme - buffer : extreme + buffer, 10);
      }
    }
  });
});

/**
 * Two risk rules that are properties of the DETECTOR, so the browser, the
 * backtest and the scanner cannot disagree about them.
 *
 * Both are asserted over the real fixtures rather than crafted candles: the
 * question is not "can this fire" but "does it ever fail across 5000 bars".
 */
describe('risk rules', () => {
  /** Replay a signal against the candles after it, as every caller does. */
  const outcomeOf = (signal: ReturnType<typeof analyseIchimoku>['signals'][number], candles: Candle[]) => {
    const start = candles.findIndex((c) => c.time === signal.barTime);
    if (start === -1) return null;
    const rules = {
      direction: signal.direction,
      entry: signal.entry,
      stop: signal.stop,
      targets: signal.targets ?? [signal.target],
      fractions: ICHIMOKU.targetFractions,
      breakEven:
        signal.breakEven !== null && signal.breakEvenStop !== null
          ? { trigger: signal.breakEven, stop: signal.breakEvenStop }
          : null,
    };
    let state = openExit(rules);
    let banked = 0;
    for (let i = start + 1; i < candles.length; i++) {
      const stepped = stepExit(candles[i]!, rules, state);
      state = stepped.state;
      for (const fill of stepped.fills) if (fill.at.startsWith('tp')) banked++;
      if (stepped.done) {
        const at = stepped.fills[stepped.fills.length - 1]?.at;
        return { closedAt: candles[i]!.time, stopped: banked === 0 && at === 'sl' };
      }
    }
    return null; // still running at the end of the data
  };

  describe('minimum stop distance', () => {
    it('never emits a signal whose stop is tighter than the floor', () => {
      for (const [csv, symbol] of PAIRS) {
        const candles = parseCsv(csv);
        const { signals } = analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0);
        for (const s of signals) {
          expect(s.stopPips, `${symbol} ${s.id} stop ${s.stopPips}`).toBeGreaterThanOrEqual(
            ICHIMOKU.minStopPips,
          );
        }
      }
    });

    it('is actually removing signals, not passing because none were tight', () => {
      // Guard the guard: a floor that filtered nothing would pass the test
      // above for ever while doing nothing at all.
      let tight = 0;
      for (const [csv, symbol] of PAIRS) {
        const candles = parseCsv(csv);
        const { signals } = analyseIchimoku(candles, symbol, '1H', { ...ICHIMOKU, minStopPips: 0 }, 0);
        tight += signals.filter((s) => s.stopPips < ICHIMOKU.minStopPips).length;
      }
      expect(tight).toBeGreaterThan(0);
    });

    it('lets everything through when the floor is off', () => {
      const candles = parseCsv(eurusd);
      const off = analyseIchimoku(candles, 'EUR/USD', '1H', { ...ICHIMOKU, minStopPips: 0 }, 0);
      const on = analyseIchimoku(candles, 'EUR/USD', '1H', ICHIMOKU, 0);
      expect(off.signals.length).toBeGreaterThan(on.signals.length);
    });
  });

  describe('cooldown after a stop-out', () => {
    it('opens nothing on a pair for an hour after it is stopped out', () => {
      const cooldown = ICHIMOKU.cooldownMinutesAfterStop * 60;
      let checked = 0;
      for (const [csv, symbol] of PAIRS) {
        const candles = parseCsv(csv);
        const { signals } = analyseIchimoku(candles, symbol, '1H', ICHIMOKU, 0);
        for (let i = 0; i < signals.length - 1; i++) {
          const out = outcomeOf(signals[i]!, candles);
          if (!out?.stopped) continue;
          checked++;
          expect(
            signals[i + 1]!.barTime,
            `${symbol}: a signal opened ${signals[i + 1]!.barTime - out.closedAt}s after a stop`,
          ).toBeGreaterThanOrEqual(out.closedAt + cooldown);
        }
      }
      // Guard the guard again: the fixtures must contain stop-outs.
      expect(checked, 'there must be stop-outs to check against').toBeGreaterThan(10);
    });

    it('does not pause the pair after a win or a break-even scratch', () => {
      // A trade that banked a target is a winner, and a break-even close
      // was at a profit by design. Pausing on those would throw away good
      // signals for no reason, so the rule is narrow on purpose.
      const candles = parseCsv(eurusd);
      const { signals } = analyseIchimoku(candles, 'EUR/USD', '1H', ICHIMOKU, 0);
      const cooldown = ICHIMOKU.cooldownMinutesAfterStop * 60;
      let followedSoon = 0;
      for (let i = 0; i < signals.length - 1; i++) {
        const out = outcomeOf(signals[i]!, candles);
        if (!out || out.stopped) continue;
        if (signals[i + 1]!.barTime < out.closedAt + cooldown) followedSoon++;
      }
      expect(followedSoon, 'a non-stop close must not pause the pair').toBeGreaterThan(0);
    });
  });
});
