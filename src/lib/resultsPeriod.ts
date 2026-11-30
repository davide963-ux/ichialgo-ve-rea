/**
 * Which trades belong to a period, and what the curve through them is.
 *
 * Pure and separate from the drawing so it can be tested without a canvas —
 * the arithmetic is the part a reader will act on, and "it looked right" is
 * not a check.
 */
import type { StoredSignal } from '../hooks/useSignalHistory';
import type { CurvePoint } from './resultsImage';

export type Period = 'day' | 'week';

/** Local midnight today, and local midnight seven days ago, in seconds. */
export function periodStart(period: Period, now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (period === 'week') d.setDate(d.getDate() - 6); // today plus the six before it
  return Math.floor(d.getTime() / 1000);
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

export interface PeriodResult {
  points: CurvePoint[];
  trades: number;
  wins: number;
  unit: 'R' | 'pips';
}

/**
 * Build the curve.
 *
 * `symbol` null means every pair, which is drawn in R: this project does not
 * add a USD/JPY pip to a EUR/USD pip anywhere else and must not start here.
 * One pair is drawn in pips, which within that pair are comparable and are
 * what a reader actually wants to see.
 *
 * A trade with no stop distance cannot be expressed in R, so it is left out
 * of the combined curve rather than counted as zero — and its absence is
 * visible in `trades`, which counts what the curve actually plots.
 */
export function buildPeriod(
  signals: readonly StoredSignal[],
  { period, symbol = null, now = Date.now() }: { period: Period; symbol?: string | null; now?: number },
): PeriodResult {
  const from = periodStart(period, now);
  const unit: 'R' | 'pips' = symbol === null ? 'R' : 'pips';

  const rows = signals
    .filter((s) => (symbol === null ? true : s.symbol === symbol))
    .filter((s) => {
      const at = closedAt(s);
      return at !== null && at >= from;
    })
    // Oldest first: a curve is a story told forwards.
    .sort((a, b) => (closedAt(a) ?? 0) - (closedAt(b) ?? 0));

  const points: CurvePoint[] = [];
  let cum = 0;
  let wins = 0;

  for (const s of rows) {
    const pips = s.result_pips;
    if (pips === null || !Number.isFinite(pips)) continue; // 'expired': never observed
    let value: number;
    if (unit === 'R') {
      const risk = s.stop_pips;
      if (risk === null || !Number.isFinite(risk) || risk === 0) continue;
      value = pips / risk;
    } else {
      value = pips;
    }
    cum += value;
    const won = s.result.startsWith('tp');
    if (won) wins++;
    points.push({ cum, value, won, label: `${s.symbol} ${s.result.toUpperCase()}` });
  }

  return { points, trades: points.length, wins, unit };
}

/** "Mon 30 Nov 2026" or "24 – 30 Nov 2026". */
export function periodLabel(period: Period, now = Date.now()): string {
  const end = new Date(now);
  if (period === 'day') {
    return end.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  }
  const start = new Date(periodStart('week', now) * 1000);
  const sameMonth = start.getMonth() === end.getMonth();
  const left = start.toLocaleDateString(undefined, sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'short' });
  const right = end.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return `${left} – ${right}`;
}
