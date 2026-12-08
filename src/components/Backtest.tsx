/**
 * Replay the strategy over the last two months, with either entry on or off.
 *
 * WHAT IT IS FOR
 * ──────────────
 * One question: is the Kijun/Tenkan pullback worth trading? The live switches
 * can answer it, but only by waiting a month per configuration. This answers
 * it against history that has already happened.
 *
 * WHAT IT IS NOT
 * ──────────────
 * A return. The R it reports is SIGNAL-SCORING R — the distance to the
 * furthest level reached, at full size — which runs several times better
 * than an account that scales out in thirds would. That is the right unit
 * for comparing the two entries against each other and the wrong one for
 * predicting profit, so the panel says so rather than leaving it to be
 * discovered later.
 *
 * It also deliberately has no knobs beyond the two entries. A panel that let
 * you tune the stop buffer or the targets against past data is a machine for
 * fitting the rules to history, which is how a strategy that backtests
 * beautifully loses money live.
 */
import { useCallback, useState } from 'react';
import type { Entries } from './EntrySwitches';

interface Tally {
  trades: number;
  wins: number;
  losses: number;
  scratches: number;
  pips: number;
  r: number;
  winRate: number;
}

interface Result {
  entries: Entries;
  timeframe: string;
  windowDays: number;
  from: number | null;
  to: number;
  open: number;
  overall: Tally;
  byEntry: { breakout: Tally; pullback: Tally };
  byPair: Record<string, Tally>;
  errors: string[];
}

const PRESETS: { label: string; entries: Entries }[] = [
  { label: 'Both', entries: { breakout: true, pullback: true } },
  { label: 'Breakout only', entries: { breakout: true, pullback: false } },
  { label: 'Pullback only', entries: { breakout: false, pullback: true } },
];

const signed = (n: number, dp = 1) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(dp)}`;
const day = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

export function Backtest({ token }: { token: string }) {
  const [runs, setRuns] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (label: string, entries: Entries) => {
      if (busy) return;
      setBusy(label);
      setError(null);
      try {
        const res = await fetch('/api/admin', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ action: 'backtest', entries }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || out?.ok === false) throw new Error(out?.errorMessage || `Failed (HTTP ${res.status}).`);
        setRuns((prev) => ({ ...prev, [label]: out.result }));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not run it.');
      } finally {
        setBusy(null);
      }
    },
    [busy, token],
  );

  const any = Object.values(runs)[0];
  const both = runs.Both;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Backtest</h2>
        <span className="muted">
          {any ? `${any.timeframe} · ${any.from ? day(any.from) : ''} – ${day(any.to)}` : 'last 60 days · 30M'}
        </span>
      </div>

      <p className="muted sim-note">
        Runs the live detector and the live resolver over real Twelve Data history — the same code
        that trades, so there is nothing here to drift from it. Six requests per run, against the
        same key pool the scanner uses.
      </p>

      <div className="bt-runs">
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            className={runs[p.label] ? 'btn-ghost' : 'btn'}
            onClick={() => run(p.label, p.entries)}
            disabled={busy !== null}
          >
            {busy === p.label ? 'Running…' : runs[p.label] ? `${p.label} — again` : p.label}
          </button>
        ))}
      </div>

      {error && <p className="admin-error">{error}</p>}

      {Object.keys(runs).length > 0 && (
        <>
          <table className="bt-table">
            <thead>
              <tr>
                <th>Entries</th>
                <th>Trades</th>
                <th>Win rate</th>
                <th>Pips</th>
                <th>R</th>
              </tr>
            </thead>
            <tbody>
              {PRESETS.map((p) => ({ p, run: runs[p.label] }))
                .filter((x): x is { p: (typeof PRESETS)[number]; run: Result } => x.run !== undefined)
                .map(({ p, run: r }) => {
                const o = r.overall;
                return (
                  <tr key={p.label}>
                    <td>
                      <strong>{p.label}</strong>
                    </td>
                    <td className="num">{o.trades}</td>
                    <td className="num">{o.winRate}%</td>
                    <td className={`num ${o.pips >= 0 ? 'pos' : 'neg'}`}>{signed(o.pips)}</td>
                    <td className={`num ${o.r >= 0 ? 'pos' : 'neg'}`}>{signed(o.r, 2)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/*
            The per-entry split from a single "Both" run. It is not the same
            as running each alone — a disabled entry frees the pair for the
            other one, so the standalone runs trade MORE. Both numbers are
            worth seeing and they answer different questions.
          */}
          {both && (
            <>
              <p className="muted sim-note">
                Inside the “Both” run, split by which entry opened the trade. Running an entry on
                its own is not the same thing: with the other one off, the pair is free more often,
                so it takes more trades.
              </p>
              <table className="bt-table">
                <tbody>
                  {(['breakout', 'pullback'] as const).map((k) => {
                    const t = both.byEntry[k];
                    return (
                      <tr key={k}>
                        <td>{k === 'breakout' ? 'Kumo breakout' : 'Kijun/Tenkan pullback'}</td>
                        <td className="num">{t.trades}</td>
                        <td className="num">{t.winRate}%</td>
                        <td className={`num ${t.pips >= 0 ? 'pos' : 'neg'}`}>{signed(t.pips)}</td>
                        <td className={`num ${t.r >= 0 ? 'pos' : 'neg'}`}>{signed(t.r, 2)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}

          <p className="muted sim-note">
            <strong>R here is signal-scoring R</strong>, not a return: a trade is credited with the
            distance to the furthest level it reached, at full size. An account scaling out in
            thirds collects a fraction of it — on real stored history, +218 pips by this convention
            was +41 by the fills. Use it to compare the two entries, not to predict profit.
          </p>

          {any && any.open > 0 && (
            <p className="muted sim-note">
              {any.open} trade{any.open === 1 ? '' : 's'} still running at the end of the window, left
              out of the totals rather than scored as finished.
            </p>
          )}
          {any && any.errors.length > 0 && <p className="admin-error">{any.errors.join(' · ')}</p>}
        </>
      )}
    </section>
  );
}
