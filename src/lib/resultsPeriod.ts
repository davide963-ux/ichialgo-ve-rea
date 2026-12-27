/**
 * Which trades a results image covers, and the totals through them.
 *
 * Pure and separate from the drawing so it can be tested without a canvas —
 * the arithmetic is what a reader will act on, and "it looked right" is not
 * a check.
 */
import type { StoredSignal } from '../hooks/useSignalHistory';
import { openPips } from './pips';

export type Period = 'day' | 'week' | 'month';

/** The word each period goes by, shared so the message and the picture agree. */
export const PERIOD_TITLE: Record<Period, string> = { day: 'DAILY', week: 'WEEKLY', month: 'MONTHLY' };

/** Local midnight on the day `atMs` falls in, in epoch seconds. */
export function localMidnight(atMs: number): number {
  const d = new Date(atMs);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/**
 * The half-open window `[from, to)` a period covers, in epoch seconds.
 *
 * `anchor` is the day being reported on — today by default, but the admin
 * can pick any past day, which is the point: a result image is usually made
 * the morning after, and a window that always ended "now" could not express
 * yesterday.
 *
 * A WEEK IS THE CALENDAR WEEK THE ANCHOR FALLS IN, NOT THE LAST SEVEN DAYS
 * ────────────────────────────────────────────────────────────────────────
 * It runs from Monday of that week to the end of the anchor day. This used
 * to be "the anchor day plus the six before it", which only produces a
 * calendar week when the anchor happens to be a Sunday — asked on a
 * Tuesday it answered with last Tuesday to this Tuesday, which is not a
 * week anybody means. The doc comment already claimed Monday-to-Sunday;
 * the code now does it.
 *
 * Early in the week the window is deliberately short: asked on Tuesday it
 * covers Monday and Tuesday. "This week so far" is the honest answer, and
 * padding it with days that have not happened would only dilute the
 * numbers it reports.
 *
 * A month is the same idea: the 1st through the end of the anchor day.
 */
export function periodRange(period: Period, anchorMs: number): { from: number; to: number } {
  const to = localMidnight(anchorMs) + 86_400;
  if (period === 'day') return { from: to - 86_400, to };
  const start = new Date(anchorMs);
  start.setHours(0, 0, 0, 0);
  // getDay() is 0 on Sunday; weeks here start on Monday, so Sunday is 6.
  if (period === 'month') start.setDate(1);
  else start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  // Re-normalised because stepping back across a DST boundary can land an
  // hour either side of midnight, which would move `from` into another day.
  start.setHours(0, 0, 0, 0);
  return { from: Math.floor(start.getTime() / 1000), to };
}

/**
 * How many pips a trade has been credited with as of the moment `t`.
 *
 * This is the whole rule, and everything else here is arithmetic on it. It
 * is a STEP FUNCTION of time that only ever climbs: zero until the first
 * target banks, then the distance to each target as it fills, then the
 * trade's final figure once it closes. A period is credited with the
 * difference across its two ends, so every pip is counted exactly once and
 * the days of a week add up to the week — that falls out of differencing a
 * step function rather than being arranged for.
 *
 * Why it is time-based rather than outcome-based: a position that banked
 * TP1 on Monday and is still running had genuinely made 22 pips on Monday.
 * That third is closed and out of the market. The old rule waited for
 * exit_at and so reported Monday as if nothing had happened.
 */
function valueAt(s: StoredSignal, t: number): number {
  /**
   * A closed trade's final figure is the last word, including the pips it
   * banked on the way — result_pips already contains them, which is why
   * banked_pips must never be added to it.
   */
  if (s.exit_at !== null && Number.isFinite(s.exit_at) && s.exit_at < t) {
    return Number.isFinite(s.result_pips as number) ? (s.result_pips as number) : 0;
  }
  return levelPips(s, reachedBy(s, t));
}

/**
 * How many targets had banked before `t`.
 *
 * Counted rather than indexed: targets fill in order, so the number of
 * stamped times earlier than `t` IS how far the trade had got. A row with no
 * target_times at all answers zero, which is what makes closed history
 * behave exactly as it did before this column existed — see 0012.
 */
function reachedBy(s: StoredSignal, t: number): number {
  const times = s.target_times;
  if (!Array.isArray(times)) return 0;
  let n = 0;
  for (const at of times) {
    if (at !== null && Number.isFinite(at) && at < t) n++;
  }
  return n;
}

/** The distance from entry to the nth target, in pips. 0 for n === 0. */
function levelPips(s: StoredSignal, n: number): number {
  if (n <= 0) return 0;
  const targets = s.targets;
  if (!Array.isArray(targets) || targets.length < n) return 0;
  if (s.entry === null || !Number.isFinite(s.entry)) return 0;
  const level = targets[n - 1];
  if (!Number.isFinite(level)) return 0;
  return openPips(s.symbol, s.direction === 'SHORT' ? 'SHORT' : 'LONG', s.entry, level) ?? 0;
}

/**
 * The first moment this trade put anything on the board — the earliest
 * banked target, or its close if it never banked one.
 *
 * This is where the trade is COUNTED, once, however many periods its pips
 * end up spread across. A position that banks TP1 on Monday, TP2 on Tuesday
 * and closes on Wednesday is one trade, on Monday; Tuesday and Wednesday
 * take its extra pips without counting it again. Counting it on each of the
 * three would make one position read as three in the week, and inflate the
 * win rate with it.
 */
function countedAt(s: StoredSignal): number | null {
  let first: number | null = null;
  if (Array.isArray(s.target_times)) {
    for (const at of s.target_times) {
      if (at !== null && Number.isFinite(at) && (first === null || at < first)) first = at;
    }
  }
  if (s.exit_at !== null && Number.isFinite(s.exit_at) && (first === null || s.exit_at < first)) {
    first = s.exit_at;
  }
  return first;
}

/**
 * The outcome a row is counted under.
 *
 * A trade that has banked a target is a tp even while it runs: once a target
 * fills, the outcome can only be tp<n>, never sl or be, so its win/loss
 * question is already settled and only the size is still open. That is the
 * same reasoning the header card uses to count it as a win.
 */
function outcomeOf(s: StoredSignal): 'tp' | 'sl' | 'be' | 'expired' | null {
  if (s.result.startsWith('tp')) return 'tp';
  if (s.result === 'open') return (s.targets_hit ?? 0) > 0 ? 'tp' : null;
  if (s.result === 'sl') return 'sl';
  if (s.result === 'be') return 'be';
  if (s.result === 'expired') return 'expired';
  return null;
}

export interface CurvePoint {
  /** Cumulative pips after this trade. */
  cum: number;
  /** This trade's own pips. */
  value: number;
  won: boolean;
  label: string;
}

export interface PairTotal {
  symbol: string;
  trades: number;
  wins: number;
  pips: number;
}

export interface PeriodResult {
  points: CurvePoint[];
  trades: number;
  wins: number;
  /** Net pips across everything in the window. */
  totalPips: number;
  /** The same, split by pair — where unlike units are at least visible. */
  byPair: PairTotal[];
  /**
   * The outcome split. `tp + sl + be + expired === trades`, always: a
   * breakdown that does not add up to its own total is worse than no
   * breakdown, because a reader will trust it.
   */
  tp: number;
  sl: number;
  be: number;
  expired: number;
}

/**
 * Build the totals and the curve for a period.
 *
 * Everything is in PIPS, including the all-pairs view. That is a reporting
 * decision rather than an arithmetic one: a USD/JPY pip and a EUR/USD pip
 * are not the same amount of money, so a combined total adds unlike things.
 * It is what a signal channel quotes, it is what was asked for, and the
 * per-pair split is carried alongside so the parts are always available.
 */
export function buildPeriod(
  signals: readonly StoredSignal[],
  { period, symbol = null, anchor = Date.now() }: { period: Period; symbol?: string | null; anchor?: number },
): PeriodResult {
  const { from, to } = periodRange(period, anchor);

  const scored = signals
    .filter((s) => (symbol === null ? true : s.symbol === symbol))
    .map((s) => {
      const counted = countedAt(s);
      return {
        s,
        /** What this trade gained INSIDE the window. May be zero. */
        credit: valueAt(s, to) - valueAt(s, from),
        /** Whether the window is the one that counts it as a trade. */
        counts: counted !== null && counted >= from && counted < to,
        /** Where it sits on the curve: its last move inside the window. */
        at: lastMoveIn(s, from, to),
      };
    })
    .filter((r) => r.counts || r.credit !== 0)
    // Oldest first: a curve is a story told forwards.
    .sort((a, b) => a.at - b.at);

  const points: CurvePoint[] = [];
  const byPair = new Map<string, PairTotal>();
  let cum = 0;
  let wins = 0;
  let tp = 0;
  let sl = 0;
  let be = 0;
  let expired = 0;

  for (const { s, credit, counts } of scored) {
    const outcome = counts ? outcomeOf(s) : null;

    /**
     * 'expired' carries no pips: this system never saw how it ended, and
     * counting it as zero would put a number on an unobserved outcome. It
     * is still COUNTED, because a trade that happened and was not measured
     * is not a trade that did not happen.
     */
    if (outcome === 'expired') {
      expired++;
      continue;
    }

    if (outcome === 'tp') tp++;
    else if (outcome === 'sl') sl++;
    else if (outcome === 'be') be++;

    const won = outcome === 'tp';
    if (won) wins++;

    cum += credit;
    points.push({
      cum,
      value: credit,
      won: credit > 0 || won,
      label: `${s.symbol} ${labelFor(s)}`,
    });

    const t = byPair.get(s.symbol) ?? { symbol: s.symbol, trades: 0, wins: 0, pips: 0 };
    // Pips accrue wherever they were made; the TRADE belongs to one period.
    if (counts) t.trades++;
    if (won) t.wins++;
    t.pips += credit;
    byPair.set(s.symbol, t);
  }

  return {
    points,
    // Everything this window COUNTS, measured or not, so the outcome split
    // below always adds up to it. Pips from a trade counted in an earlier
    // period are in totalPips without being counted again here, which is
    // the point of crediting a period with what moved inside it.
    trades: tp + sl + be + expired,
    wins,
    tp,
    sl,
    be,
    expired,
    totalPips: cum,
    // Best pair first: the image has room for a few, and the reader wants
    // the ones that carried the period.
    byPair: [...byPair.values()].sort((a, b) => b.pips - a.pips),
  };
}

/**
 * When, inside the window, this trade last moved — so the curve steps in the
 * order the pips were actually made. Falls back to the window's start for a
 * row whose move is not individually timed (closed history, where the whole
 * result lands at exit_at).
 */
function lastMoveIn(s: StoredSignal, from: number, to: number): number {
  let at = from;
  if (Array.isArray(s.target_times)) {
    for (const t of s.target_times) {
      if (t !== null && Number.isFinite(t) && t >= from && t < to && t > at) at = t;
    }
  }
  if (s.exit_at !== null && Number.isFinite(s.exit_at) && s.exit_at >= from && s.exit_at < to && s.exit_at > at) {
    at = s.exit_at;
  }
  return at;
}

/** What to call the row on the curve: its outcome, or how far it has got. */
function labelFor(s: StoredSignal): string {
  if (s.result !== 'open') return s.result.toUpperCase();
  const hit = s.targets_hit ?? 0;
  return hit > 0 ? `TP${hit} RUNNING` : 'RUNNING';
}

/**
 * "Mon 30 Nov 2026" for a day, "7 – 8 Dec 2026" for a week,
 * "1 – 27 December 2026" for a month so far and "November 2026" for a whole one.
 *
 * A week asked for on its own Monday is one day long, and "8 – 8 Dec 2026"
 * reads like a mistake, so that case collapses to the single date.
 */
export function periodLabel(period: Period, anchorMs: number): string {
  const end = new Date(localMidnight(anchorMs) * 1000);
  if (period === 'day') {
    return end.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
  }
  if (period === 'month') {
    const days = end.getDate();
    const name = end.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    if (days === new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate()) return name;
    return days === 1 ? `1 ${name}` : `1 – ${days} ${name}`;
  }
  const { from } = periodRange(period, anchorMs);
  const start = new Date(from * 1000);
  const right_ = { day: 'numeric', month: 'short', year: 'numeric' } as const;
  if (start.getTime() === end.getTime()) return end.toLocaleDateString(undefined, right_);
  const sameMonth = start.getMonth() === end.getMonth();
  const left = start.toLocaleDateString(undefined, sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'short' });
  const right = end.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return `${left} – ${right}`;
}
