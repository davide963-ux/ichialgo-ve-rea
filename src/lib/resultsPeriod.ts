/**
 * Which trades a results image covers, and the totals through them.
 *
 * Pure and separate from the drawing so it can be tested without a canvas —
 * the arithmetic is what a reader will act on, and "it looked right" is not
 * a check.
 */
import type { StoredSignal } from '../hooks/useSignalHistory';

export type Period = 'day' | 'week';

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
 * A week is the anchor day plus the six before it, so "week ending Sunday"
 * is Monday-to-Sunday rather than an arbitrary seven days back from a clock.
 */
export function periodRange(period: Period, anchorMs: number): { from: number; to: number } {
  const to = localMidnight(anchorMs) + 86_400;
  if (period === 'day') return { from: to - 86_400, to };
  const start = new Date(anchorMs);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 6);
  return { from: Math.floor(start.getTime() / 1000), to };
}

/**
 * A trade belongs to the period by when it CLOSED, not when it opened.
 *
 * A position entered on Friday and closed on Monday is Monday's result: the
 * money moved then, and a weekly image that excluded it would show a week
 * whose trades do not add up to the week's outcome.
 */
const closedAt = (s: StoredSignal): number | null =>
  s.exit_at !== null && Number.isFinite(s.exit_at) ? s.exit_at : null;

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

  const rows = signals
    .filter((s) => (symbol === null ? true : s.symbol === symbol))
    .filter((s) => {
      const at = closedAt(s);
      return at !== null && at >= from && at < to;
    })
    // Oldest first: a curve is a story told forwards.
    .sort((a, b) => (closedAt(a) ?? 0) - (closedAt(b) ?? 0));

  const points: CurvePoint[] = [];
  const byPair = new Map<string, PairTotal>();
  let cum = 0;
  let wins = 0;
  let tp = 0;
  let sl = 0;
  let be = 0;
  let expired = 0;

  for (const s of rows) {
    const pips = s.result_pips;
    /**
     * 'expired' carries no pips: this system never saw how it ended, and
     * counting it as zero would put a number on an unobserved outcome. It
     * is still COUNTED, because a trade that happened and was not measured
     * is not a trade that did not happen.
     */
    if (pips === null || !Number.isFinite(pips)) {
      if (s.result === 'expired') expired++;
      continue;
    }

    if (s.result.startsWith('tp')) tp++;
    else if (s.result === 'sl') sl++;
    else if (s.result === 'be') be++;

    cum += pips;
    const won = s.result.startsWith('tp');
    if (won) wins++;
    points.push({ cum, value: pips, won, label: `${s.symbol} ${s.result.toUpperCase()}` });

    const t = byPair.get(s.symbol) ?? { symbol: s.symbol, trades: 0, wins: 0, pips: 0 };
    t.trades++;
    if (won) t.wins++;
    t.pips += pips;
    byPair.set(s.symbol, t);
  }

  return {
    points,
    // Everything that resolved in the window, measured or not, so the
    // outcome split below always adds up to it.
    trades: points.length + expired,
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

/** "Mon 30 Nov 2026" for a day, "24 – 30 Nov 2026" for a week. */
export function periodLabel(period: Period, anchorMs: number): string {
  const end = new Date(localMidnight(anchorMs) * 1000);
  if (period === 'day') {
    return end.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
  }
  const { from } = periodRange('week', anchorMs);
  const start = new Date(from * 1000);
  const sameMonth = start.getMonth() === end.getMonth();
  const left = start.toLocaleDateString(undefined, sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'short' });
  const right = end.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return `${left} – ${right}`;
}
