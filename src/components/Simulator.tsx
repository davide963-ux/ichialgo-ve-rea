/**
 * What a real account would have done with these signals.
 *
 * ADMIN ONLY, DELIBERATELY. This is an instrument for judging the system,
 * not a number to publish: it disagrees with the pip table on the public
 * pages, for a reason that takes three paragraphs to explain.
 *
 * Two curves, because the database cannot tell them apart. `targets_hit`
 * records that a level was REACHED, never how much was closed there, so a
 * position scaled out in thirds and one closed whole at TP2 leave identical
 * rows. The real account is somewhere between the two.
 */
import { useMemo, useState } from 'react';
import type { StoredSignal } from '../hooks/useSignalHistory';
import { simulate, type SimResult } from '../lib/simulator';

const money = (v: number): string =>
  `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;

const pct = (v: number): string =>
  `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`;

export function Simulator({ signals }: { signals: readonly StoredSignal[] }) {
  const [capital, setCapital] = useState(10_000);
  const [riskPercent, setRiskPercent] = useState(1);
  const [costPips, setCostPips] = useState(0.7);
  const [symbol, setSymbol] = useState<string | null>(null);
  const [entryType, setEntryType] = useState<string | null>(null);

  const pairs = useMemo(() => [...new Set(signals.map((s) => s.symbol))].sort(), [signals]);

  const scale = useMemo(
    () => simulate(signals, { capital, riskPercent, costPips, symbol, entryType, policy: 'scale' }),
    [signals, capital, riskPercent, costPips, symbol, entryType],
  );
  const full = useMemo(
    () => simulate(signals, { capital, riskPercent, costPips, symbol, entryType, policy: 'full' }),
    [signals, capital, riskPercent, costPips, symbol, entryType],
  );

  /**
   * The two entries, always shown and never filtered away.
   *
   * One strategy fires on a Kumo breakout and on a Kijun/Tenkan pullback,
   * and a single total cannot say which of them is working. It took
   * splitting these to see that the breakout was carrying the pullback
   * almost exactly — so this is a permanent fixture rather than something
   * behind the filter, which is where a question nobody thinks to ask goes
   * to die.
   */
  const byEntry = useMemo(
    () =>
      [...new Set(signals.map((s) => s.entry_type).filter((e): e is string => !!e))]
        .sort()
        .map((type) => ({
          type,
          r: simulate(signals, { capital, riskPercent, costPips, symbol, entryType: type, policy: 'scale' }),
        }))
        .filter((x) => x.r.trades > 0),
    [signals, capital, riskPercent, costPips, symbol],
  );

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Account simulator</h2>
        <span className="muted">{scale.trades} closed trades</span>
      </div>

      <p className="muted sim-note">
        What {money(capital)} would have done, sized at {riskPercent}% of the running balance per trade.
        These are <strong>not</strong> the pip figures on the public pages: those credit a trade with the
        furthest level it reached at full size, which is how you score a signal — not what an account
        collects.
      </p>

      <div className="admin-image-controls">
        <label>
          <span className="muted">Starting capital</span>
          <input
            type="number"
            min={100}
            step={500}
            value={capital}
            onChange={(e) => setCapital(Math.max(100, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span className="muted">Risk per trade, %</span>
          <input
            type="number"
            min={0.1}
            max={10}
            step={0.1}
            value={riskPercent}
            onChange={(e) => setRiskPercent(Math.min(10, Math.max(0.1, Number(e.target.value) || 0.1)))}
          />
        </label>
        <label>
          <span className="muted">Cost per trade, pips</span>
          <input
            type="number"
            min={0}
            step={0.1}
            value={costPips}
            onChange={(e) => setCostPips(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span className="muted">Pair</span>
          <select value={symbol ?? ''} onChange={(e) => setSymbol(e.target.value || null)}>
            <option value="">All pairs</option>
            {pairs.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="muted">Entry</span>
          <select value={entryType ?? ''} onChange={(e) => setEntryType(e.target.value || null)}>
            <option value="">Both entries</option>
            <option value="breakout">Kumo breakout</option>
            <option value="pullback">Kijun/Tenkan pullback</option>
          </select>
        </label>
      </div>

      {byEntry.length > 1 && <EntrySplit rows={byEntry} />}

      <div className="sim-band">
        <SimCard title="Scaling out in thirds" sub="what the EA does" r={scale} tone="scale" />
        <SimCard title="Closing whole at the target" sub="what the pip table describes" r={full} tone="full" />
      </div>

      <SimCurve scale={scale} full={full} capital={capital} />

      <p className="muted sim-note">
        The gap between the two lines is not uncertainty about the arithmetic — it is a gap in what is
        recorded. A row says a target was <em>reached</em>, never how much came off there, so a trade
        scaled in thirds and one closed whole at TP2 are indistinguishable. A real account sits between
        them.
      </p>
    </section>
  );
}

const ENTRY_LABEL: Record<string, string> = {
  breakout: 'Kumo breakout',
  pullback: 'Kijun/Tenkan pullback',
};

/**
 * Which entry is carrying the system.
 *
 * In R, not pips, and not money: these are two populations of trades with
 * different stop sizes, and R is the only unit in which they can sit in the
 * same column. Shown under the scale-out policy, which is what the EA runs.
 *
 * Always visible, because a combined total is exactly what hid this.
 */
function EntrySplit({ rows }: { rows: readonly { type: string; r: SimResult }[] }) {
  const total = rows.reduce((sum, x) => sum + x.r.totalR, 0);
  return (
    <div className="sim-entries">
      <div className="sim-entries-head muted">By entry, scaling out</div>
      <table>
        <thead>
          <tr>
            <th>Entry</th>
            <th>Trades</th>
            <th>Win</th>
            <th>Total R</th>
            <th>Avg R</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ type, r }) => {
            const good = r.totalR >= 0;
            return (
              <tr key={type}>
                <td>{ENTRY_LABEL[type] ?? type}</td>
                <td>{r.trades}</td>
                <td>{r.winRate.toFixed(0)}%</td>
                <td className={good ? 'pos' : 'neg'}>
                  {good ? '+' : '−'}
                  {Math.abs(r.totalR).toFixed(2)}
                </td>
                <td className={r.totalR >= 0 ? 'pos' : 'neg'}>
                  {r.totalR >= 0 ? '+' : '−'}
                  {Math.abs(r.totalR / Math.max(1, r.trades)).toFixed(3)}
                </td>
              </tr>
            );
          })}
          <tr className="sim-entries-total">
            <td>Both</td>
            <td>{rows.reduce((n, x) => n + x.r.trades, 0)}</td>
            <td />
            <td className={total >= 0 ? 'pos' : 'neg'}>
              {total >= 0 ? '+' : '−'}
              {Math.abs(total).toFixed(2)}
            </td>
            <td />
          </tr>
        </tbody>
      </table>
      <p className="muted sim-note">
        If one of these is negative while the total is positive, the other is carrying it — and the
        combined figure above will never say so.
      </p>
    </div>
  );
}

function SimCard({
  title,
  sub,
  r,
  tone,
}: {
  title: string;
  sub: string;
  r: SimResult;
  tone: 'scale' | 'full';
}) {
  const up = r.returnPct >= 0;
  return (
    <div className={`sim-card sim-card-${tone}`}>
      <div className="sim-card-head">
        <strong>{title}</strong>
        <span className="muted">{sub}</span>
      </div>
      <div className={`sim-figure ${up ? 'pos' : 'neg'}`}>{money(r.final)}</div>
      <div className={`sim-return ${up ? 'pos' : 'neg'}`}>{pct(r.returnPct)}</div>
      <dl className="sim-stats">
        <div>
          <dt>Win rate</dt>
          <dd>{r.trades > 0 ? `${r.winRate.toFixed(0)}%` : '—'}</dd>
        </div>
        <div>
          <dt>Profit factor</dt>
          <dd>{r.profitFactor > 0 ? r.profitFactor.toFixed(2) : '—'}</dd>
        </div>
        <div>
          <dt>Max drawdown</dt>
          <dd>{r.maxDrawdownPct.toFixed(1)}%</dd>
        </div>
        <div>
          <dt>Total R</dt>
          <dd>
            {r.totalR >= 0 ? '+' : '−'}
            {Math.abs(r.totalR).toFixed(2)}
          </dd>
        </div>
        <div>
          <dt>Best / worst</dt>
          <dd>
            {r.bestR.toFixed(2)} / {r.worstR.toFixed(2)}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * Both curves on one set of axes.
 *
 * An SVG rather than a canvas: it is a few dozen points, it needs no fonts
 * loaded and no decoding, and it stays sharp when the page is zoomed.
 *
 * Both lines start at the opening balance and are plotted against the same
 * index, so the x axis is trades rather than time. Two policies produce the
 * same trades in the same order — only the amounts differ — which is what
 * makes comparing them at a glance meaningful.
 */
function SimCurve({ scale, full, capital }: { scale: SimResult; full: SimResult; capital: number }) {
  const W = 720;
  const H = 220;
  const pad = 10;

  const all = [...scale.points, ...full.points];
  if (all.length === 0) {
    return <p className="muted sim-note">No closed trades yet, so there is nothing to simulate.</p>;
  }

  const lo = Math.min(capital, ...all.map((p) => p.balance));
  const hi = Math.max(capital, ...all.map((p) => p.balance));
  const span = hi - lo || 1;
  const steps = Math.max(scale.points.length, full.points.length);

  const path = (pts: readonly { balance: number }[]): string =>
    [capital, ...pts.map((p) => p.balance)]
      .map((b, i) => {
        const x = pad + (i / Math.max(1, steps)) * (W - pad * 2);
        const y = H - pad - ((b - lo) / span) * (H - pad * 2);
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  const startY = H - pad - ((capital - lo) / span) * (H - pad * 2);

  return (
    <div className="sim-chart">
      <svg className="sim-curve" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Simulated equity curves">
        {/* The opening balance: everything above it is profit. */}
        <line x1={pad} y1={startY} x2={W - pad} y2={startY} className="sim-zero" />
        <path d={path(full.points)} className="sim-line sim-full" />
        <path d={path(scale.points)} className="sim-line sim-scale" />
      </svg>
      <div className="sim-legend muted">
        <span>
          <i className="sim-key sim-scale" /> scaling out
        </span>
        <span>
          <i className="sim-key sim-full" /> closing whole
        </span>
        <span>{money(capital)} start</span>
      </div>
    </div>
  );
}
