/**
 * The Ichimoku system, from OANDA's Ichimoku Cloud trading guide.
 *
 * Four approaches that "work together", as one detector:
 *
 *   entry A   Kumo breakout — a trend CHANGE after consolidation
 *   entry B   Tenkan/Kijun pullback — a trend CONTINUATION
 *   filter    Chikou against its prior 26-period price, on both
 *   geometry  the Kumo and Kijun as support and resistance, which is where
 *             the stop goes
 *
 *                   price vs the Kumo
 *                          |
 *          +---------------+---------------+
 *          |                               |
 *      crossed it                    already clear of it
 *          |                               |
 *     cloud ahead turns             Tenkan on the trade's side
 *     the same way                         |
 *          |                         pullback reaches Tenkan or Kijun
 *          |                               |
 *          |                         closes back through Kijun on a
 *          |                         candle of the trade's own colour
 *          |                               |
 *          +---------------+---------------+
 *                          |
 *                  Chikou clear of its prior 26-period close
 *                          |
 *                       SIGNAL
 *                          |
 *          stop beyond the structure the entry relied on:
 *            breakout -> the far cloud edge
 *            pullback -> Kijun-sen
 *
 * THE RULES, QUOTED
 * ─────────────────
 * Breakout: "Price breaks above the cloud." / "Cloud is turning bullish
 * (Span A crossing above span B)". Bearish is the mirror.
 *
 * Pullback, bullish: "Price above the Cloud (green coloured)." —
 *   "Tenkan-sen (Conversion line) is above Kijun-sen (Base line)."
 *   "Pullback touches or dips slightly below Tenkan-sen (Conversion line) or
 *    Kijun-sen (Base line)."
 *   "Price closes above Kijun-sen (Base line) with a bullish candlestick."
 * Bearish: price below the Cloud, Tenkan below Kijun, pullback touches or
 * rebounds slightly above either line, close below Kijun on a bearish candle.
 *
 * Chikou: "the lagging span is being used as a trend confirmation tool to
 * filter out false breakouts from prior consolidation/sideways ranges."
 * Bullish needs it "above its prior 26-period price", bearish below.
 *
 * TWO THINGS THAT LOOK LIKE DETAILS AND ARE NOT
 * ────────────────────────────────────────────
 * 1. BOTH ENTRIES ARE TWO-STAGE. A breakout waits for the span twist and a
 *    pullback waits for its confirming close, and in the article's own
 *    examples the second event arrives hours or a day later — AUD/USD broke
 *    at 1am SGT and Span A crossed at 4am; NZD/USD broke down on 18 November
 *    and crossed on the 19th. An implementation that tested both conditions
 *    on one bar would reject every illustration in the article it claims to
 *    follow.
 *
 * 2. CHIKOU IS AGAINST THAT BAR'S CLOSE. OANDA compares the lagging span with
 *    "its prior 26-period PRICE". A stricter test against the whole bar's
 *    range is defensible and is a different rule, so it is not used here.
 */
import { ICHIMOKU, type EntryType, type IchimokuConfig } from '../../config/ichimokuStrategy';
import type { Timeframe } from '../../config/timeframes';
import type { IchimokuSeries } from '../../lib/indicators';
import type { Candle } from '../marketData';
import { bearishCandle, bullishCandle, ichimokuContext, minBarsFor, px, rangeOver, type BarFacts } from './ichimokuBars';
import { buildSignal, openExit, signalId, signalTimeMs, stepExit, type ExitRules, type ExitState } from './signalTicket';
import type { Direction, IchimokuLevel, IchimokuSignal, SignalCheck } from './types';

export const STRATEGY = 'ichimoku' as const;

export { rangeOver, signalTimeMs };
export type { Direction, IchimokuLevel, IchimokuSignal } from './types';

export interface IchimokuAnalysis {
  ichimoku: IchimokuSeries;
  /** The 26-bar range at each bar, in price units. */
  range: (number | null)[];
  signals: IchimokuSignal[];
  /** What the newest bar leaves the pair sitting in, for the live watcher. */
  level: IchimokuLevel | null;
  reason: 'ok' | 'not-enough-bars';
}

export const ichimokuSignalId = (symbol: string, timeframe: Timeframe, barTime: number) =>
  signalId(STRATEGY, symbol, timeframe, barTime);

export const minBars = (config: IchimokuConfig = ICHIMOKU): number => minBarsFor(config.rangePeriod);

/** OANDA's Chikou test: the lagging span against its prior 26-period close. */
function chikouClear(f: BarFacts, long: boolean): boolean | null {
  if (!f.back) return null;
  return long ? f.bar.close > f.back.close : f.bar.close < f.back.close;
}

/** Is the cloud being drawn 26 ahead the trade's colour? */
function twisted(f: BarFacts, long: boolean): boolean | null {
  if (f.aheadA === null || f.aheadB === null) return null;
  return long ? f.aheadA > f.aheadB : f.aheadA < f.aheadB;
}

/**
 * "Pullback touches or dips slightly below Tenkan-sen or Kijun-sen."
 *
 * With Tenkan on the trade's side — which the setup requires — Tenkan is the
 * nearer line, so reaching either means the low (or high) got to Tenkan.
 * Which line it actually reached is reported, because a dip to Kijun is a
 * deeper pullback than a dip to Tenkan and a reader should see which.
 */
function pullbackLine(
  bar: Candle,
  tenkan: number | null,
  kijun: number,
  long: boolean,
  maxDip: number | null = null,
): 'tenkan' | 'kijun' | null {
  // "Slightly" below: a bar that reached past Kijun by more than `maxDip`
  // broke the line rather than touched it, so it does not count at all.
  if (maxDip !== null && (long ? bar.low < kijun - maxDip : bar.high > kijun + maxDip)) return null;
  if (long) {
    if (bar.low <= kijun) return 'kijun';
    if (tenkan !== null && bar.low <= tenkan) return 'tenkan';
    return null;
  }
  if (bar.high >= kijun) return 'kijun';
  if (tenkan !== null && bar.high >= tenkan) return 'tenkan';
  return null;
}

/**
 * The pullback's standing conditions: clear of the cloud, Tenkan agreeing,
 * and — when `pullbackNeedsCloudColour` is on — the cloud green for a long
 * and red for a short, as OANDA's rule states.
 */
function pullbackSetupHolds(f: BarFacts, long: boolean, config: IchimokuConfig = ICHIMOKU): boolean {
  if (long ? f.side !== 'above' : f.side !== 'below') return false;
  if (config.pullbackNeedsCloudColour && (long ? !(f.senkouA > f.senkouB) : !(f.senkouA < f.senkouB))) return false;
  if (f.tenkan === null) return false;
  return long ? f.tenkan > f.kijun : f.tenkan < f.kijun;
}

/**
 * Where the stop goes: beyond whatever the entry relied on.
 *
 * This is the article's own geometry, not a number chosen to make the
 * backtest look better. Kijun "acts as dynamic support/resistance"; the Kumo
 * is "a potential future support zone if price is above the Cloud". A
 * pullback is a bet that the base line holds, so its stop sits beyond the
 * base line. A breakout is a bet that price has left the zone, so its stop
 * sits beyond the far edge of that zone — a stop inside the cloud would be
 * taken out by the cloud the trade just crossed.
 *
 * The buffer is ours: a stop exactly on the line is taken out by the wick
 * that retests it.
 */
function stopFor(
  f: BarFacts,
  entry: EntryType,
  long: boolean,
  config: IchimokuConfig,
  /** Retest only: the deepest point the retest reached inside the cloud. */
  extreme?: number,
): { stop: number; level: number } {
  const buffer = f.range * config.stopBuffer;
  // A retest is a bet that the cloud held, and HowToTrade asks for a "tight
  // stop-loss": so the stop sits just past the retest's own extreme, which is
  // by construction inside the cloud and short of its far edge.
  const level =
    entry === 'retest' && extreme !== undefined
      ? extreme
      : entry === 'pullback'
        ? f.kijun
        : long
          ? Math.min(f.senkouA, f.senkouB)
          : Math.max(f.senkouA, f.senkouB);
  return { stop: long ? level - buffer : level + buffer, level };
}

/**
 * A position this pair is holding, and the reason it stays quiet.
 *
 * ONE TRADE PER PAIR, AND THE DETECTOR IS WHERE THAT LIVES
 * ───────────────────────────────────────────────────────
 * A signal is an instruction to open a trade. While that trade is running,
 * another signal on the same pair is not a second opportunity — it is the
 * same money, already committed. So the pair goes quiet from the moment a
 * signal fires until price touches its stop or its target.
 *
 * This belongs HERE rather than in each consumer, and that is the whole
 * point. The backtest enforced it (`skippedWhileOpen`) and the live scanner
 * did not: it wrote every signal in its lookback window as a separate open
 * trade, so one pair could hold eight at once. The two then measured
 * different strategies — the backtest reporting one trade where the stored
 * history reported eight — and nothing in the code said which was right.
 * With the rule inside the detector, every caller gets it by construction:
 * the backtest, the live engine in the browser, and the scanner that writes
 * the database all run this same function.
 *
 * It costs signal volume, and a lot of it: around 89% of what the raw rules
 * produced was a signal the account could not have acted on.
 */
interface OpenPosition {
  /** The levels the trade opened with, break-even trigger included. */
  rules: ExitRules;
  /** How far through those rules it has got — the stop may have moved. */
  state: ExitState;
  /** Bar index of the fill, so the entry bar itself cannot close the trade. */
  at: number;
  barTime: number;
  kind: EntryType;
  /**
   * Targets banked so far. A trade that took one and then had the rest
   * stopped is a WINNER, so it must not start the post-stop cooldown.
   */
  banked: number;
}

/** What the detector is waiting for between the two bars of a setup. */
interface Pending {
  kind: EntryType;
  direction: Direction;
  at: number;
  /**
   * For a breakout: the close that crossed. For a pullback: the extreme
   * reached. For a retest: the deepest low (high, for a short) since it armed.
   */
  price: number;
  line?: 'tenkan' | 'kijun';
  cloudPips?: number;
  /**
   * Breakout only: has the leading cloud been AGAINST the trade at or after
   * the break? `twistMustCross` needs this to tell a real red→green turn
   * from a cloud that was already green.
   */
  sawAgainst?: boolean;
  /** Pullback only: armed by the bar now being judged, so it may confirm itself. */
  sameBar?: boolean;
}

/**
 * The pair's current state, as the dashboard and the pair page read it.
 *
 * Built in two places — a bar the detector worked through, and a bar it
 * skipped because a trade was running — so it is a function rather than a
 * literal. The two differ only in what is passed for `pending` and
 * `position`, and a pair cannot be both: a setup is what you have before a
 * trade, a position is what you have after it.
 */
function levelAt(
  f: BarFacts,
  symbol: string,
  timeframe: Timeframe,
  detectedAt: number,
  clear: boolean,
  long: boolean,
  pending: Pending | null,
  position: OpenPosition | null,
): IchimokuLevel {
  return {
    symbol,
    timeframe,
    kijun: f.kijun,
    tenkan: f.tenkan,
    band: f.tenkan === null ? Math.abs(f.senkouA - f.senkouB) : Math.abs(f.tenkan - f.kijun),
    range: f.range,
    direction: clear ? (long ? 'LONG' : 'SHORT') : null,
    side: f.side,
    // Armed means "able to take a setup": not already in one, and not
    // already in a trade.
    armed: pending === null && position === null,
    pending: pending?.kind ?? null,
    inBand: pending !== null,
    openTrade: position
      ? {
          direction: position.rules.direction,
          entryType: position.kind,
          entry: position.rules.entry,
          // The stop as it stands NOW, which is the entry once break-even has
          // armed — showing the original would misstate the live risk.
          stop: position.state.stop,
          targets: position.rules.targets,
          /** How many of them have already banked. */
          filled: position.state.filled,
          movedToBreakEven: position.state.movedToBreakEven,
          barTime: position.barTime,
        }
      : null,
    barTime: f.bar.time,
    updatedAt: detectedAt,
    senkouA: f.senkouA,
    senkouB: f.senkouB,
    senkouAheadA: f.aheadA,
    senkouAheadB: f.aheadB,
    cloudBullish: f.cloudBullish,
    tenkanAgrees: f.tenkan === null ? false : long ? f.tenkan > f.kijun : f.tenkan < f.kijun,
    backHigh: f.back?.high ?? null,
    backLow: f.back?.low ?? null,
    backClose: f.back?.close ?? null,
  };
}

export function analyseIchimoku(
  candles: readonly Candle[],
  symbol: string,
  timeframe: Timeframe,
  config: IchimokuConfig = ICHIMOKU,
  detectedAt = Date.now(),
): IchimokuAnalysis {
  const ctx = ichimokuContext(candles, symbol, config.rangePeriod);

  if (candles.length < minBars(config)) {
    return { ichimoku: ctx.series, range: ctx.range, signals: [], level: null, reason: 'not-enough-bars' };
  }

  const signals: IchimokuSignal[] = [];
  let pending: Pending | null = null;
  let position: OpenPosition | null = null;
  let prevSide: BarFacts['side'] | null = null;
  let level: IchimokuLevel | null = null;

  /**
   * Record the signal and return the position it opens, or null if the
   * ticket is unusable.
   *
   * It RETURNS the position rather than assigning it, so the one place a
   * pair becomes committed is visible at the call site. (TypeScript also
   * cannot narrow a variable written only inside a closure, so the hidden
   * version made `position` read as `never` further down — a good sign that
   * the side effect was in the wrong place.)
   */
  const emit = (
    f: BarFacts,
    kind: EntryType,
    direction: Direction,
    checks: SignalCheck[],
    extreme?: number,
  ): OpenPosition | null => {
    const long = direction === 'LONG';
    const { stop, level: stopLevel } = stopFor(f, kind, long, config, extreme);
    const entry = f.bar.close;
    /**
     * The pair is paused after a stop-out.
     *
     * Refused HERE rather than by skipping the bar, and that is the same
     * lesson `tradeFrom` carries: a `continue` would leave `prevSide` stale,
     * so a cloud break that happened DURING the pause would be reported as
     * a break on the first bar after it. Arming, expiry and the side
     * tracking all keep running; the only thing that cannot happen is a new
     * position.
     */
    if (pausedUntil !== null && f.bar.time < pausedUntil) return null;

    const risk = Math.abs(entry - stop);
    if (risk <= 0) return null;
    /**
     * Too tight to be a trade. See `minStopPips`: the stop is a fraction of
     * the 26-bar range, so a few pips means the range has collapsed and the
     * spread is about to be a quarter of the risk.
     *
     * Refused HERE, where the ticket is built, so the browser, the backtest
     * and the scanner all refuse the same signals — and so the rest of the
     * bar's bookkeeping still runs.
     */
    if (config.minStopPips > 0 && risk / f.pip < config.minStopPips) return null;
    /**
     * Three targets at fixed multiples of the risk, nearest first. The
     * furthest is what `rewardMultiple` names and what sizes the ticket; the
     * nearer two exist so a trade that goes your way and comes back has
     * banked something rather than nothing.
     */
    const targets = config.targetMultiples.map((m) => (long ? entry + risk * m : entry - risk * m));
    const target = long ? entry + risk * config.rewardMultiple : entry - risk * config.rewardMultiple;
    /**
     * Break-even arms a fixed number of pips into profit and moves the stop
     * a smaller fixed number the same way — far enough past the entry that
     * the scratch covers the spread rather than paying it. Null when off.
     */
    const ahead = (pips: number) => (long ? entry + pips * f.pip : entry - pips * f.pip);
    const breakEven =
      config.breakEvenAtPips > 0
        ? { trigger: ahead(config.breakEvenAtPips), stop: ahead(config.breakEvenLockPips) }
        : null;

    signals.push(
      buildSignal(
        {
          strategy: STRATEGY,
          symbol,
          timeframe,
          facts: f,
          detectedAt,
          source: 'candle',
          direction,
          entry,
          checks,
        },
        {
          stop,
          target,
          targets,
          stopLevel,
          entryType: kind,
          breakEven: breakEven?.trigger ?? null,
          breakEvenStop: breakEven?.stop ?? null,
        },
      ),
    );
    // The pair is now committed, and stays that way until price decides.
    const rules: ExitRules = {
      direction,
      entry,
      stop,
      targets,
      fractions: config.targetFractions,
      breakEven,
    };
    return { rules, state: openExit(rules), at: f.i, barTime: f.bar.time, kind, banked: 0 };
  };

  /**
   * Bar time until which this pair is paused after a stop-out, or null.
   *
   * Held across the loop rather than derived, because the stop that caused
   * it may be far behind the bar being judged.
   */
  let pausedUntil: number | null = null;

  for (let i = 1; i < candles.length; i++) {
    const f = ctx.at(i);
    const last = i === candles.length - 1;
    if (!f) {
      continue;
    }

    const long = f.side === 'above';
    const short = f.side === 'below';
    const clear = long || short;

    /**
     * ── before the cutoff: indicators only ────────────────────────────
     *
     * These bars are real and their Ichimoku lines matter — the cloud at
     * Monday's open is drawn from them. What they must not do is open a
     * trade, or the first day of a restarted history arrives already
     * holding a position from before it started.
     *
     * `prevSide` still advances, and here that is the POINT rather than a
     * subtlety: a cloud break that happened before the cutoff is not ours
     * to take afterwards. Leaving it stale would report Friday's break as
     * Monday's.
     */
    if (config.tradeFrom !== null && f.bar.time < config.tradeFrom) {
      prevSide = f.side;
      if (last) level = levelAt(f, symbol, timeframe, detectedAt, clear, long, null, null);
      continue;
    }

    // ── a position in progress holds the pair ────────────────────────────
    // Checked before anything else, because while a trade is running there
    // is nothing to arm and nothing to confirm: the next thing that happens
    // on this pair is its stop or its target.
    if (position) {
      // The fill was at the entry bar's CLOSE, so everything that bar did is
      // already behind the position — letting it resolve the trade would be
      // deciding it against a bar it never held.
      if (i > position.at) {
        const held = position;
        const { fills, done, state } = stepExit(f.bar, held.rules, held.state);
        for (const fill of fills) if (fill.at.startsWith('tp')) held.banked++;
        /**
         * The pair is free when the position is FLAT, not when the first
         * target fills. A partially scaled-out trade still has money in the
         * market and still has a stop that can be hit, so taking a new
         * signal on top of it would be holding two positions on one pair —
         * the thing one-trade-per-pair exists to prevent.
         */
        if (done) {
          /**
           * A genuine stop pauses the pair. Not a partial winner whose
           * remainder was stopped — that banked money — and not a
           * break-even scratch, which closed at a profit by design.
           */
          const closedAt = fills[fills.length - 1]?.at;
          if (held.banked === 0 && closedAt === 'sl' && config.cooldownMinutesAfterStop > 0) {
            pausedUntil = f.bar.time + config.cooldownMinutesAfterStop * 60;
          }
          position = null;
        } else held.state = state;
      }

      if (position) {
        /**
         * prevSide is updated even though this bar is skipped, and that is
         * load-bearing. Leaving it stale would make the first bar after the
         * exit compare against the cloud side from BEFORE the trade, and a
         * pair that crossed the cloud mid-trade would then report a "break"
         * on a bar where nothing crossed. The break happened while we were
         * committed elsewhere; it is not ours to take afterwards.
         */
        prevSide = f.side;
        if (last) level = levelAt(f, symbol, timeframe, detectedAt, clear, long, null, position);
        continue;
      }
    }

    // ── a cloud break ARMS the breakout setup ────────────────────────────
    // A break is a TRANSITION. Price that has been above the cloud for fifty
    // bars has not "broken above" it, and testing the state instead would
    // fire continuously through every trend.
    const before = prevSide;
    // A close back out of the cloud while a retest in the same direction is
    // waiting is that retest's confirmation, not a fresh break.
    const retestWaiting = pending?.kind === 'retest' && pending.direction === (long ? 'LONG' : 'SHORT');
    /**
     * `entries.breakout` gates the ARM, not just the emit.
     *
     * A break that arms and then never fires still occupies `pending`, and
     * `pending.kind === 'breakout'` is exactly what stops a pullback arming
     * underneath it. Switching the breakout off while letting it arm would
     * therefore suppress pullbacks too, and the experiment would measure
     * neither entry.
     */
    if (config.entries.breakout && prevSide !== null && f.side !== prevSide && clear && !retestWaiting) {
      pending = {
        kind: 'breakout',
        direction: long ? 'LONG' : 'SHORT',
        at: i,
        price: f.bar.close,
        cloudPips: f.cloudPips,
        sawAgainst: false,
      };
    }
    prevSide = f.side;

    // ── expire a setup whose own conditions have gone ────────────────────
    if (pending) {
      const wantLong = pending.direction === 'LONG';
      const stillClear = wantLong ? long : short;
      const limit =
        pending.kind === 'breakout'
          ? config.twistWithinBars
          : pending.kind === 'retest'
            ? config.retestWithinBars
            : config.confirmWithinBars;
      if (pending.kind === 'retest') {
        // A retest is ALLOWED to close inside the cloud — that is what a test
        // of it looks like. What ends it is breaking the far edge, wick
        // included ("fails to break it"), or running out of time.
        const bottom = Math.min(f.senkouA, f.senkouB);
        const top = Math.max(f.senkouA, f.senkouB);
        if ((wantLong ? f.bar.low <= bottom : f.bar.high >= top) || i - pending.at > limit) pending = null;
        else pending.price = wantLong ? Math.min(pending.price, f.bar.low) : Math.max(pending.price, f.bar.high);
      } else if (!stillClear || i - pending.at > limit) pending = null;
      else if (pending.kind === 'pullback' && !pullbackSetupHolds(f, wantLong, config)) pending = null;
      else if (pending.kind === 'breakout' && twisted(f, wantLong) === false) pending.sawAgainst = true;
    }

    // ── entry C: the Kumo retest arms on a touch of the cloud ─────────────
    // Price was clear of the cloud on the previous bar, and this bar reached
    // into it without breaking the far edge. Never over a breakout still
    // waiting for its twist; it does replace a pullback, because a dip that
    // reached the cloud went past Kijun and Tenkan on the way.
    if (config.kumoRetest && pending?.kind !== 'breakout' && pending?.kind !== 'retest' && (before === 'above' || before === 'below')) {
      const wantLong = before === 'above';
      const top = Math.max(f.senkouA, f.senkouB);
      const bottom = Math.min(f.senkouA, f.senkouB);
      const touched = wantLong ? f.bar.low <= top && f.bar.low > bottom : f.bar.high >= bottom && f.bar.high < top;
      const colour = wantLong ? f.senkouA > f.senkouB : f.senkouA < f.senkouB;
      if (touched && colour) {
        pending = {
          kind: 'retest',
          direction: wantLong ? 'LONG' : 'SHORT',
          at: i,
          price: wantLong ? f.bar.low : f.bar.high,
          cloudPips: f.cloudPips,
        };
      }
    }

    // ── entry C completes on a close back out, on the trade's candle ─────
    // May be the touch bar itself: a candle that dips into the cloud and
    // closes back above it is the "bounce" in HowToTrade's example.
    if (pending?.kind === 'retest' && (pending.direction === 'LONG' ? long : short)) {
      const rLong = pending.direction === 'LONG';
      const candleAgrees = rLong ? bullishCandle(f.bar) : bearishCandle(f.bar);
      const colour = rLong ? f.senkouA > f.senkouB : f.senkouA < f.senkouB;
      const rChikou = chikouClear(f, rLong);
      const chikouOk = !config.chikouFiltersRetest || rChikou === true;
      if (candleAgrees && colour && chikouOk) {
        const bars = i - pending.at;
        const opened = emit(
          f,
          'retest',
          pending.direction,
          [
            {
              label: `Price was ${rLong ? 'above' : 'below'} the Cloud before the retest`,
              pass: true,
              detail: `the bar before the touch closed ${rLong ? 'above' : 'below'} the Kumo`,
              required: true,
            },
            {
              label: `Retest reached the Cloud and held its far edge`,
              pass: true,
              detail: `${bars === 0 ? 'on this bar' : `${bars} bar${bars === 1 ? '' : 's'} ago`}, ${rLong ? 'deepest low' : 'highest high'} ${px(pending.price)}, far edge ${px(rLong ? Math.min(f.senkouA, f.senkouB) : Math.max(f.senkouA, f.senkouB))}`,
              required: true,
            },
            {
              label: `Closed back ${rLong ? 'above' : 'below'} the Cloud with a ${rLong ? 'bullish' : 'bearish'} candle`,
              pass: true,
              detail: `open ${px(f.bar.open)} -> close ${px(f.bar.close)}`,
              required: true,
            },
            {
              label: `Cloud is ${rLong ? 'green' : 'red'}`,
              pass: true,
              detail: `Span A ${px(f.senkouA)} ${rLong ? '>' : '<'} Span B ${px(f.senkouB)}`,
              required: true,
            },
            {
              label: 'Chikou clear of its prior 26-period price',
              pass: rChikou,
              detail:
                rChikou === null
                  ? 'fewer than 26 bars behind this one'
                  : `close ${px(f.bar.close)} vs ${px(f.back?.close)} 26 bars back`,
              required: config.chikouFiltersRetest,
            },
          ],
          pending.price,
        );
        if (opened) {
          position = opened;
          pending = null;
          if (last) level = levelAt(f, symbol, timeframe, detectedAt, clear, long, null, position);
          continue;
        }
      }
    }

    if (last) level = levelAt(f, symbol, timeframe, detectedAt, clear, long, pending, position);

    if (!clear) continue; // inside the cloud: no trend either to start or resume
    const direction: Direction = long ? 'LONG' : 'SHORT';
    const chikou = chikouClear(f, long);

    // ── entry A: the breakout completes when the cloud ahead turns ───────
    // Taken first: a cloud break is the rarer and more significant event, and
    // a bar that is both a break confirmation and a pullback confirmation is
    // the start of a trend rather than the resumption of one.
    if (pending?.kind === 'breakout' && pending.direction === direction) {
      const twist = twisted(f, long);
      const crossed = !config.twistMustCross || pending.sawAgainst === true;
      if (twist === true && chikou === true && crossed) {
        const bars = i - pending.at;
        const opened = emit(f, 'breakout', direction, [
          {
            label: `Price broke ${long ? 'above' : 'below'} the Cloud`,
            pass: true,
            detail: bars === 0 ? `on this bar, close ${px(pending.price)}` : `${bars} bar${bars === 1 ? '' : 's'} ago, close ${px(pending.price)}`,
            required: true,
          },
          {
            label: `Cloud turning ${long ? 'bullish' : 'bearish'}`,
            pass: true,
            detail: `Span A ${px(f.aheadA)} ${long ? '>' : '<'} Span B ${px(f.aheadB)}, 26 bars ahead`,
            required: true,
          },
          {
            label: 'Chikou clear of its prior 26-period price',
            pass: true,
            detail: `close ${px(f.bar.close)} vs ${px(f.back?.close)} 26 bars back`,
            required: true,
          },
          {
            /**
             * Not a gate. OANDA: "price breakouts and breakdowns through a
             * thick Cloud are considered more significant." A thin-cloud
             * break is still a break, just a weaker one — and it already
             * costs less, because the stop sits beyond a thinner zone.
             */
            label: 'Broke through a thick Cloud',
            pass: (pending.cloudPips ?? 0) >= (f.range / f.pip) * 0.15,
            detail: `cloud was ${(pending.cloudPips ?? 0).toFixed(1)} pips thick at the break`,
            required: false,
          },
        ]);
        if (opened) {
          position = opened;
          pending = null;
          continue;
        }
      }
    }

    // ── entry B: the pullback completes on its confirming close ──────────
    // Switched off, the whole block is skipped: no arm, no fire, and no
    // `pending` left behind to interfere with the breakout.
    if (config.entries.pullback && pullbackSetupHolds(f, long, config)) {
      const maxDip = config.maxDipBeyondLine === null ? null : config.maxDipBeyondLine * f.range;
      // A bar that touches the line AND closes back through Kijun on the
      // trade's candle is a complete setup on its own when pullbackSameBar
      // is on. It never overrides a breakout still waiting for its twist.
      const touchNow = pullbackLine(f.bar, f.tenkan, f.kijun, long, maxDip);
      if (config.pullbackSameBar && touchNow && pending?.kind !== 'breakout' && pending?.kind !== 'retest' && !(pending?.kind === 'pullback' && pending.direction === direction)) {
        pending = { kind: 'pullback', direction, at: i, price: long ? f.bar.low : f.bar.high, line: touchNow, sameBar: true };
      }
      if (pending?.kind === 'pullback' && pending.direction === direction && (i > pending.at || pending.sameBar === true)) {
        const closedThrough = long ? f.bar.close > f.kijun : f.bar.close < f.kijun;
        const candleAgrees = long ? bullishCandle(f.bar) : bearishCandle(f.bar);
        const chikouOk = !config.chikouFiltersPullback || chikou === true;

        if (closedThrough && candleAgrees && chikouOk) {
          const bars = i - pending.at;
            const opened = emit(f, 'pullback', direction, [
            {
              label: `Price ${long ? 'above' : 'below'} the Cloud`,
              pass: true,
              detail: `close ${px(f.bar.close)} is ${f.side} the Kumo (${px(f.senkouA)} / ${px(f.senkouB)})`,
              required: true,
            },
            {
              label: `Tenkan ${long ? 'above' : 'below'} Kijun`,
              pass: true,
              detail: `${px(f.tenkan)} vs ${px(f.kijun)}`,
              required: true,
            },
            {
              label: `Pullback reached ${pending.line === 'kijun' ? 'Kijun-sen' : 'Tenkan-sen'}`,
              pass: true,
              detail:
                bars === 0
                  ? `on this bar, ${long ? 'low' : 'high'} ${px(pending.price)}`
                  : `${bars} bar${bars === 1 ? '' : 's'} ago, ${long ? 'low' : 'high'} ${px(pending.price)}`,
              required: true,
            },
            {
              label: `Closed ${long ? 'above' : 'below'} Kijun with a ${long ? 'bullish' : 'bearish'} candle`,
              pass: true,
              detail: `open ${px(f.bar.open)} -> close ${px(f.bar.close)}, Kijun ${px(f.kijun)}`,
              required: true,
            },
            {
              label: 'Chikou clear of its prior 26-period price',
              pass: chikou,
              detail:
                chikou === null
                  ? 'fewer than 26 bars behind this one'
                  : `close ${px(f.bar.close)} vs ${px(f.back?.close)} 26 bars back`,
              required: config.chikouFiltersPullback,
            },
          ]);
          if (opened) {
            position = opened;
            pending = null;
            continue;
          }
        }
      }

      // A touch arms (or re-arms) the pullback — but never over a breakout
      // that is still waiting for its twist, which is the bigger event.
      const line = touchNow;
      if (line && pending?.kind !== 'breakout' && pending?.kind !== 'retest') {
        pending = { kind: 'pullback', direction, at: i, price: long ? f.bar.low : f.bar.high, line };
      }
    }
  }

  return { ichimoku: ctx.series, range: ctx.range, signals, level, reason: 'ok' };
}
