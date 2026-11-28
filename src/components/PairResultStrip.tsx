import type { StoredSignal } from '../hooks/useSignalHistory';
import { formatNumber } from '../lib/format';

/**
 * One card per pair: how its recent signals actually turned out.
 *
 * WHY A STRIP OF OUTCOMES RATHER THAN A WIN RATE
 * ──────────────────────────────────────────────
 * A single percentage hides the thing a reader most wants to know, which is
 * the SHAPE of the recent run: three stop-outs then a full target reads very
 * differently from four scratches, and both can be "25%". The strip is the
 * last dozen results oldest-to-newest, so a streak looks like a streak.
 *
 * With three take-profits an outcome is not binary either. A trade that
 * banked tp1 and had the rest stopped is a WIN — a third of the position
 * came off in profit — and the badge says tp1 rather than hiding it inside
 * "won" or, worse, counting it as a loss because the last slice stopped.
 */

/** Shortest honest label for each outcome, and how it should read. */
const BADGE: Record<string, { text: string; tone: string; hint: string }> = {
  tp3: { text: '3', tone: 'pos', hint: 'all three targets' },
  tp2: { text: '2', tone: 'pos', hint: 'two targets, remainder stopped' },
  tp1: { text: '1', tone: 'pos', hint: 'one target, remainder stopped' },
  tp: { text: 'T', tone: 'pos', hint: 'target (single-target rule)' },
  be: { text: '=', tone: 'muted', hint: 'scratched at break-even' },
  sl: { text: '×', tone: 'neg', hint: 'stopped for the full risk' },
  expired: { text: '·', tone: 'muted', hint: 'aged out before price decided' },
  nofill: { text: '·', tone: 'muted', hint: 'never filled (retired rule)' },
  open: { text: '○', tone: '', hint: 'still running' },
};

export interface PairSummary {
  symbol: string;
  /** Oldest first, so the strip reads left to right like a timeline. */
  recent: StoredSignal[];
  resolved: number;
  wins: number;
  netPips: number | null;
}

/** Group stored signals by pair and keep the most recent `limit` of each. */
export function summarisePairs(signals: readonly StoredSignal[], limit = 12): PairSummary[] {
  const by = new Map<string, StoredSignal[]>();
  for (const s of signals) {
    if (!by.has(s.symbol)) by.set(s.symbol, []);
    by.get(s.symbol)!.push(s);
  }

  return [...by.entries()]
    .map(([symbol, rows]) => {
      // `signals` arrives newest first; the strip wants the opposite.
      const ordered = [...rows].sort((a, b) => a.bar_time - b.bar_time);
      const done = ordered.filter((r) => r.result !== 'open' && r.result !== 'expired');
      const scored = done.filter((r) => r.result_pips !== null);
      return {
        symbol,
        recent: ordered.slice(-limit),
        resolved: done.length,
        wins: done.filter((r) => r.result.startsWith('tp')).length,
        netPips: scored.length > 0 ? scored.reduce((a, r) => a + (r.result_pips ?? 0), 0) : null,
      };
    })
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

interface Props {
  pairs: PairSummary[];
  selected: string | null;
  onSelect: (symbol: string | null) => void;
}

export function PairResultStrip({ pairs, selected, onSelect }: Props) {
  return (
    <div className="pair-strip-grid">
      {pairs.map((p) => {
        const on = selected === p.symbol;
        return (
          <button
            key={p.symbol}
            type="button"
            className={`pair-strip${on ? ' on' : ''}`}
            aria-pressed={on}
            onClick={() => onSelect(on ? null : p.symbol)}
          >
            <span className="pair-strip-head">
              <strong>{p.symbol}</strong>
              <span className={`num ${(p.netPips ?? 0) > 0 ? 'pos' : (p.netPips ?? 0) < 0 ? 'neg' : 'muted'}`}>
                {p.netPips === null ? '—' : `${p.netPips > 0 ? '+' : ''}${formatNumber(p.netPips, 0)}`}
              </span>
            </span>

            <span className="pair-strip-badges" aria-label={`Last ${p.recent.length} results`}>
              {p.recent.map((r) => {
                const b = BADGE[r.result] ?? BADGE.open!;
                return (
                  <span key={r.id} className={`result-dot ${b.tone}`} title={`${r.direction ?? ''} — ${b.hint}`}>
                    {b.text}
                  </span>
                );
              })}
            </span>

            <span className="pair-strip-foot muted">
              {p.resolved === 0
                ? 'nothing resolved yet'
                : `${p.wins} of ${p.resolved} reached a target`}
            </span>
          </button>
        );
      })}
    </div>
  );
}
