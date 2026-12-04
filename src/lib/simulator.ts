/**
 * What a real account would have done with these signals.
 *
 * WHY THE SITE'S PIP TOTAL CANNOT BE USED FOR THIS
 * ────────────────────────────────────────────────
 * `result_pips` credits a trade with the distance to the FURTHEST level it
 * reached, at full size. That is the right way to score a SIGNAL — price
 * went that far in its favour — and it is not what an account collects,
 * because scaling out means only a third of the position was ever at the
 * last target. Measured on real history the gap is large: +218 pips by the
 * site's convention against +41 by the fills.
 *
 * So everything here is rebuilt from the fills on the row.
 *
 * AND WHY PIPS ARE NOT MONEY EITHER
 * ─────────────────────────────────
 * A pip is worth a position, and position size is inverse to the stop. Two
 * trades of twenty pips are not the same amount of money if one risked ten
 * pips and the other fifty. Everything below is therefore measured in R —
 * multiples of the risk taken — which is the only unit in which trades with
 * different stops can be added up. On the same real history the pips were
 * positive while R was negative, which is exactly that effect and is
 * invisible if you only ever look at pips.
 *
 * THE BAND, AND WHY THERE HAS TO BE ONE
 * ─────────────────────────────────────
 * Nothing on a row records HOW MUCH was closed at each target. `targets_hit`
 * says a level was REACHED. A trade scaled out in thirds and a trade closed
 * whole at TP2 produce identical rows, so no amount of care here can tell
 * them apart. Both policies are therefore computed and the truth lies
 * between them — on real history they differ by twelve points of return,
 * which is far too much to pick one and call it the answer.
 */
import type { StoredSignal } from '../hooks/useSignalHistory';
import { pipSize } from './pips';

/** How a position is assumed to have left the market. */
export type ExitPolicy = 'scale' | 'full';

export interface SimOptions {
  /** Opening balance. */
  capital?: number;
  /** Fraction of the CURRENT balance risked per trade, as a percentage. */
  riskPercent?: number;
  /** Spread plus commission, in pips, charged once per trade. */
  costPips?: number;
  policy?: ExitPolicy;
  symbol?: string | null;
  /**
   * 'breakout' or 'pullback', or null for both.
   *
   * One strategy, two entries — and they are worth measuring apart. On the
   * first 59 closed trades the breakout made +8.8R and the pullback lost
   * 7.8R, which nets out to almost nothing and is completely invisible in a
   * combined figure.
   */
  entryType?: string | null;
}

export interface SimPoint {
  /** When the trade closed, in epoch seconds. */
  at: number;
  /** Balance after it. */
  balance: number;
  symbol: string;
  /** What it made, in multiples of the risk taken. */
  r: number;
  money: number;
}

export interface SimResult {
  points: SimPoint[];
  capital: number;
  final: number;
  returnPct: number;
  trades: number;
  wins: number;
  winRate: number;
  /** Gross win divided by gross loss. Below 1 is a losing system. */
  profitFactor: number;
  maxDrawdownPct: number;
  totalR: number;
  bestR: number;
  worstR: number;
}

/** Signed pips from entry to `price`, positive when the trade is in profit. */
function gain(s: StoredSignal, price: number): number {
  const pip = pipSize(s.symbol);
  const long = s.direction !== 'SHORT';
  const entry = s.entry as number;
  return (long ? price - entry : entry - price) / pip;
}

/**
 * The pips a position actually collected, by policy.
 *
 * Returns null for a trade this cannot speak for: still open, expired
 * unobserved, or missing the entry or stop that everything else is measured
 * from. Those are left out rather than counted as zero — a trade nobody
 * watched is not a trade that made nothing.
 */
export function tradePips(s: StoredSignal, policy: ExitPolicy): number | null {
  if (s.result === 'open' || s.result === 'expired' || s.result === 'nofill') return null;
  if (s.exit_at === null || s.entry === null || s.stop_loss === null) return null;
  if (s.exit_price === null) return null;

  const targets = Array.isArray(s.targets) && s.targets.length > 0 ? s.targets : [s.take_profit];
  const list = targets.filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  if (list.length === 0) return null;

  const n = list.length;
  const hit = Math.max(0, Math.min(Number(s.targets_hit ?? 0), n));

  if (policy === 'full') {
    // The whole position left at the furthest level reached, or at the exit
    // when no level was. This is the upper bound, and it is also exactly
    // what the site's pip convention describes.
    return hit > 0 ? gain(s, list[hit - 1]!) : gain(s, s.exit_price);
  }

  // A third at each target, the remainder wherever it actually went.
  let pips = 0;
  for (let i = 0; i < hit; i++) pips += gain(s, list[i]!) / n;
  if (hit < n) pips += (gain(s, s.exit_price) * (n - hit)) / n;
  return pips;
}

/**
 * Run the account.
 *
 * Trades are applied in the order they CLOSED, because that is the order the
 * money moved and compounding depends on it.
 */
export function simulate(signals: readonly StoredSignal[], opts: SimOptions = {}): SimResult {
  const capital = opts.capital ?? 10_000;
  const riskPercent = opts.riskPercent ?? 1;
  const costPips = opts.costPips ?? 0.7;
  const policy = opts.policy ?? 'scale';

  const rows = signals
    .filter((s) => (opts.symbol == null ? true : s.symbol === opts.symbol))
    .filter((s) => (opts.entryType == null ? true : s.entry_type === opts.entryType))
    .filter((s) => s.exit_at !== null)
    .slice()
    .sort((a, b) => (a.exit_at ?? 0) - (b.exit_at ?? 0));

  const points: SimPoint[] = [];
  let balance = capital;
  let peak = capital;
  let maxDd = 0;
  let wins = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let totalR = 0;

  for (const s of rows) {
    const pips = tradePips(s, policy);
    if (pips === null) continue;

    const stopPips = Math.abs((s.entry as number) - (s.stop_loss as number)) / pipSize(s.symbol);
    // A trade with no distance between entry and stop cannot be sized, so it
    // cannot be simulated. It is dropped rather than divided by.
    if (!(stopPips > 0)) continue;

    const r = (pips - costPips) / stopPips;
    const money = balance * (riskPercent / 100) * r;
    balance += money;
    totalR += r;

    if (money > 0) {
      wins++;
      grossWin += money;
    } else {
      grossLoss -= money;
    }

    peak = Math.max(peak, balance);
    maxDd = Math.max(maxDd, peak > 0 ? (peak - balance) / peak : 0);
    points.push({ at: s.exit_at as number, balance, symbol: s.symbol, r, money });
  }

  const trades = points.length;
  return {
    points,
    capital,
    final: balance,
    returnPct: capital > 0 ? (balance / capital - 1) * 100 : 0,
    trades,
    wins,
    winRate: trades > 0 ? (wins / trades) * 100 : 0,
    // Infinity would render as a lie on a page; a system with no losses yet
    // simply has no ratio to show.
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : 0,
    maxDrawdownPct: maxDd * 100,
    totalR,
    bestR: points.length ? Math.max(...points.map((p) => p.r)) : 0,
    worstR: points.length ? Math.min(...points.map((p) => p.r)) : 0,
  };
}
