/**
 * The equity curve, in R.
 *
 * WHY R AND NOT PIPS
 * ──────────────────
 * /history is emphatic that net pips is per pair and never summed: a JPY pip
 * is 0.01 and a EUR/USD pip is 0.0001, so one total would be a sum of unlike
 * things. An equity curve is by definition ONE line across every pair, so it
 * cannot be drawn in pips without telling that exact lie.
 *
 * R — the trade's result divided by the risk it took — is dimensionless. A
 * +1R on USD/JPY and a +1R on EUR/USD are the same statement about the
 * strategy, whatever a pip was worth. It is the only honest unit for a single
 * curve, and it is also the unit a reader can map onto their own account:
 * risk 1% per trade and the curve is a percentage.
 *
 * TWO CONVENTIONS, AND WHY BOTH ARE HERE
 * ──────────────────────────────────────
 * The position comes off in thirds, one third at each of the three targets.
 * That makes "how did this trade end" two different questions:
 *
 *   FILLS  — what the account actually did. A third banked at each target it
 *            reached, and the REMAINDER exited wherever `exit_price` says it
 *            did. A trade that tags TP3 is +2R, not +3R: only the last third
 *            got the full 3R, the first third stopped earning at 1R.
 *
 *   FULL   — the convention `result_pips` already uses, and therefore the one
 *            behind every pip figure on /history: the distance to the
 *            furthest level price reached, as if the whole position had been
 *            carried there. A TP3 is +3R.
 *
 * FULL is a score for the SIGNAL — how far the move went. FILLS is a
 * statement about the ACCOUNT. Neither is wrong, and on this project's own
 * record they disagree by more than 20R, so publishing one without the other
 * would be publishing a number nobody could reconcile with the other page.
 * Both are offered; FILLS is the default, because a page titled "equity" is
 * making a claim about money.
 *
 * NOTHING HERE MODELS THE STRATEGY
 * ────────────────────────────────
 * Every input is a column the scanner already wrote: `entry`, `stop_loss`,
 * `targets`, `targets_hit`, `exit_price`, `result_pips`, `stop_pips`. This
 * file never decides where a stop should have gone or when it should have
 * moved — it reads where price was observed to leave. That is deliberate:
 * a second opinion about the rules is exactly what this project does not
 * want in it.
 */
import type { StoredSignal } from '../hooks/useSignalHistory';

export type Convention = 'fills' | 'full';

/** One step of the curve: a closed trade and where it left the balance. */
export interface EquityPoint {
  id: string;
  symbol: string;
  entryType: string | null;
  result: StoredSignal['result'];
  /** When the trade closed, in epoch seconds. The x axis. */
  at: number;
  /** This trade's own result, in R. */
  r: number;
  /** Cumulative R after it. */
  equity: number;
  /** Highest `equity` seen up to and including this point. */
  peak: number;
  /** How far below that peak this point sits, as a positive R figure. */
  drawdown: number;
}

export interface Drawdown {
  /** Depth in R, positive. */
  depth: number;
  /** Equity at the peak it fell from. */
  from: number;
  /** Epoch seconds of the peak, and of the trough. */
  peakAt: number;
  troughAt: number;
  /** Whether equity has since made a new high. */
  recovered: boolean;
}

export interface EquityStats {
  trades: number;
  /** Final cumulative R. */
  net: number;
  /** Highest equity the curve ever reached. */
  peak: number;
  /** The deepest peak-to-trough fall. Null with no losing stretch at all. */
  maxDrawdown: Drawdown | null;
  /** How far below the running peak the curve sits right now, in R. */
  currentDrawdown: number;
  wins: number;
  losses: number;
  scratches: number;
  /** Mean R of the winning trades, and of the losing ones (negative). */
  avgWin: number | null;
  avgLoss: number | null;
  /** Mean R per trade — the number that decides whether this is worth doing. */
  expectancy: number;
  /** Gross win R divided by gross loss R. Null when nothing lost. */
  profitFactor: number | null;
  /** Worst run of consecutive losing trades. */
  worstStreak: number;
}

/** A price, expressed as a multiple of the trade's own risk. */
function rAt(signal: StoredSignal, price: number): number | null {
  const { entry, stop_loss: stop, direction } = signal;
  if (entry === null || stop === null || direction === null) return null;
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return null;
  const signed = direction === 'LONG' ? price - entry : entry - price;
  return signed / risk;
}

/**
 * What one closed trade did, in R, under the chosen convention.
 *
 * Returns null for a trade the convention cannot speak about: one still
 * running, one that expired without an observed outcome, or one missing a
 * column it needs. A null is DROPPED rather than counted as zero — a trade
 * we cannot measure is not a trade that broke even.
 */
export function tradeR(signal: StoredSignal, convention: Convention): number | null {
  if (signal.result === 'open' || signal.result === 'expired' || signal.result === 'nofill') return null;

  if (convention === 'full') {
    const { result_pips: pips, stop_pips: stop } = signal;
    if (pips === null || stop === null || !(stop > 0)) return null;
    return pips / stop;
  }

  // FILLS. Each banked target contributes its own R for the share of the
  // position that came off there; whatever was left contributes the R of the
  // price it actually exited at.
  const exit = signal.exit_price;
  if (exit === null) return null;
  const targets = signal.targets ?? [];
  const share = targets.length > 0 ? 1 / targets.length : 1;
  const hit = Math.max(0, Math.min(signal.targets_hit ?? 0, targets.length));

  let r = 0;
  for (let n = 0; n < hit; n += 1) {
    const price = targets[n];
    if (price === undefined) return null;
    const leg = rAt(signal, price);
    if (leg === null) return null;
    r += leg * share;
  }
  const remainder = 1 - hit * share;
  if (remainder > 0) {
    const leg = rAt(signal, exit);
    if (leg === null) return null;
    r += leg * remainder;
  }
  return r;
}

/**
 * When a trade landed on the curve.
 *
 * `exit_at` is the honest answer. Rows that closed before migration 0012 do
 * not have one, and for those the entry bar is the only timestamp there is —
 * it puts the step slightly early rather than dropping a real trade.
 */
const closedAt = (s: StoredSignal) => s.exit_at ?? s.bar_time;

/**
 * Builds the curve: every closed trade, oldest first, with the running
 * balance, the running peak and the distance below it.
 *
 * Sorted by close time, because that is when the balance moved. The API
 * returns rows newest-first by entry bar, which is neither the order the
 * money arrived in nor the reverse of it — a trade entered on Monday can
 * close after one entered on Tuesday.
 */
export function buildCurve(signals: StoredSignal[], convention: Convention): EquityPoint[] {
  const steps = signals
    .map((s) => ({ s, r: tradeR(s, convention) }))
    .filter((x): x is { s: StoredSignal; r: number } => x.r !== null && Number.isFinite(x.r))
    .sort((a, b) => closedAt(a.s) - closedAt(b.s) || a.s.id.localeCompare(b.s.id));

  let equity = 0;
  let peak = 0;
  return steps.map(({ s, r }) => {
    equity += r;
    peak = Math.max(peak, equity);
    return {
      id: s.id,
      symbol: s.symbol,
      entryType: s.entry_type,
      result: s.result,
      at: closedAt(s),
      r,
      equity,
      peak,
      drawdown: peak - equity,
    };
  });
}

/**
 * The deepest peak-to-trough fall on the curve.
 *
 * Measured from a RUNNING peak, so the answer is the worst the curve ever
 * actually felt, not the gap between the all-time high and the all-time low.
 * The peak starts at zero: an account that goes straight down from its first
 * trade is in a drawdown, and starting the peak at the first point's equity
 * would report that as none.
 */
export function maxDrawdownOf(curve: EquityPoint[]): Drawdown | null {
  let peak = 0;
  let peakAt = curve[0]?.at ?? 0;
  let worst: Drawdown | null = null;

  for (const p of curve) {
    if (p.equity > peak) {
      peak = p.equity;
      peakAt = p.at;
      continue;
    }
    const depth = peak - p.equity;
    if (depth > 0 && (worst === null || depth > worst.depth)) {
      worst = { depth, from: peak, peakAt, troughAt: p.at, recovered: false };
    }
  }
  if (worst === null) return null;
  const { troughAt, from } = worst;
  return { ...worst, recovered: curve.some((p) => p.at > troughAt && p.equity >= from) };
}

/** A scratch — neither a win nor a loss worth counting either way. */
const SCRATCH = 0.05;

export function summarise(curve: EquityPoint[]): EquityStats {
  const wins = curve.filter((p) => p.r > SCRATCH);
  const losses = curve.filter((p) => p.r < -SCRATCH);
  const grossWin = wins.reduce((a, p) => a + p.r, 0);
  const grossLoss = losses.reduce((a, p) => a - p.r, 0);

  let streak = 0;
  let worstStreak = 0;
  for (const p of curve) {
    streak = p.r < -SCRATCH ? streak + 1 : 0;
    worstStreak = Math.max(worstStreak, streak);
  }

  const last = curve[curve.length - 1] ?? null;
  return {
    trades: curve.length,
    net: last?.equity ?? 0,
    peak: curve.reduce((a, p) => Math.max(a, p.equity), 0),
    maxDrawdown: maxDrawdownOf(curve),
    currentDrawdown: last?.drawdown ?? 0,
    wins: wins.length,
    losses: losses.length,
    scratches: curve.length - wins.length - losses.length,
    avgWin: wins.length > 0 ? grossWin / wins.length : null,
    avgLoss: losses.length > 0 ? -grossLoss / losses.length : null,
    expectancy: curve.length > 0 ? (last?.equity ?? 0) / curve.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    worstStreak,
  };
}
