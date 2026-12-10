/**
 * /equity — the whole record as one curve, plus how far it fell.
 *
 * WHAT THIS PAGE IS FOR THAT /history IS NOT
 * ──────────────────────────────────────────
 * /history answers "what did the strategy say, and what happened" row by row,
 * pair by pair, in pips. It deliberately refuses to total across pairs, and it
 * is right to: pips are not comparable between a JPY cross and a EUR pair.
 *
 * That refusal leaves one question unanswered, and it is the question anybody
 * deciding whether to follow this actually asks: taking every signal, in
 * order, did the account go up — and what was the worst stretch on the way?
 * Answering it needs a single series across every pair, which needs a unit
 * that survives the crossing. That unit is R. See src/lib/equity.ts.
 */
import { useMemo, useState } from 'react';
import { EquityCurve } from '../components/EquityCurve';
import { MetricCard } from '../components/MetricCard';
import { EQUITY } from '../config/seo';
import { useSeo } from '../hooks/useSeo';
import { useSignalHistory } from '../hooks/useSignalHistory';
import { buildCurve, summarise, type Convention } from '../lib/equity';

/** Every row the API will serve. 1000 is its cap; the table holds ~100. */
const LIMIT = 1000;

const CONVENTIONS: { id: Convention; label: string; note: string }[] = [
  {
    id: 'fills',
    label: 'by the fills',
    note:
      'What the account did. A third of the position comes off at each target, so a trade that reached ' +
      'all three is +2R — only the last third earned 3R — and the remainder is priced at the exit the ' +
      'scanner recorded.',
  },
  {
    id: 'full',
    label: 'at full size',
    note:
      'How far the move went, as if the whole position had been carried to the furthest level price ' +
      'reached. This is the convention behind every pip figure on the signals page, so the two agree.',
  },
];

/** Which colour a signed R figure wears. */
const tone = (v: number) => (v > 0 ? 'pos' : v < 0 ? 'neg' : 'muted');

const r1 = (v: number | null, digits = 2) =>
  v === null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}R`;

export function EquityPage() {
  useSeo(EQUITY);
  const { status, configured, signals, error, reload } = useSignalHistory(LIMIT);
  const [convention, setConvention] = useState<Convention>('fills');

  const curve = useMemo(() => buildCurve(signals, convention), [signals, convention]);
  const stats = useMemo(() => summarise(curve), [curve]);
  /** The other convention's bottom line, so the gap is stated, not hidden. */
  const otherNet = useMemo(
    () => summarise(buildCurve(signals, convention === 'fills' ? 'full' : 'fills')).net,
    [signals, convention],
  );

  const chosen = CONVENTIONS.find((c) => c.id === convention)!;
  const other = CONVENTIONS.find((c) => c.id !== convention)!;
  const dd = stats.maxDrawdown;

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>Equity curve</h1>
          <p className="page-sub">
            Every closed signal, in the order it closed, as one running total — and underneath it, how far that
            total sat below its own high-water mark at the time. Measured in <strong>R</strong>: the trade&rsquo;s
            result divided by the risk it took. Risk the same fraction of an account on every trade and the curve
            is that account, whatever the pair.
          </p>
        </div>
        {status === 'READY' && configured && (
          <button className="btn btn-ghost" onClick={reload}>
            Refresh
          </button>
        )}
      </div>

      {status === 'LOADING' && (
        <section className="panel">
          <p className="panel-body muted">Loading the record…</p>
        </section>
      )}

      {status === 'ERROR' && <div className="banner error">Could not load the record: {error}</div>}

      {status === 'READY' && !configured && (
        <section className="panel">
          <p className="panel-body muted">
            No database is attached yet, so there is nothing to total. The signals page explains the three steps.
          </p>
        </section>
      )}

      {status === 'READY' && configured && curve.length === 0 && (
        <section className="panel">
          <p className="panel-body muted">
            Nothing has closed yet. A signal joins this curve the moment price resolves it — a target, the stop or
            break-even. Running trades are deliberately absent: an unrealised mark is not a result.
          </p>
        </section>
      )}

      {status === 'READY' && configured && curve.length > 0 && (
        <>
          <section className="metric-strip" aria-label="Equity summary">
            <MetricCard
              label="Net"
              value={<span className={tone(stats.net)}>{r1(stats.net, 1)}</span>}
              hint={`over ${stats.trades} closed trades`}
            />
            <MetricCard
              label="Max drawdown"
              value={dd === null ? '—' : <span className="neg">−{dd.depth.toFixed(1)}R</span>}
              hint={
                dd === null
                  ? 'the curve never fell below a previous high'
                  : `from ${r1(dd.from, 1)}, ${dd.recovered ? 'since recovered' : 'not yet recovered'}`
              }
            />
            <MetricCard
              label="Expectancy"
              value={<span className={tone(stats.expectancy)}>{r1(stats.expectancy)}</span>}
              hint="average per trade — the number that decides it"
            />
            <MetricCard
              label="Hit rate"
              value={`${((stats.wins / stats.trades) * 100).toFixed(0)}%`}
              hint={`${stats.wins}W / ${stats.losses}L / ${stats.scratches} scratched`}
            />
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">Cumulative R, and the distance below its own peak</h2>
                <span className="panel-sub">
                  The upper line is the running total. The lower band is how far below the highest total yet
                  reached the curve sat at that moment — flat on the floor means a new high, and the deepest
                  point is the worst the record ever felt. Figures exclude spread.
                </span>
              </div>
            </div>
            <div className="panel-body">
              <fieldset className="control-group">
                <legend>Counted</legend>
                <div className="chip-row">
                  {CONVENTIONS.map((c) => (
                    <label key={c.id} className={`chip${convention === c.id ? ' on' : ''}`}>
                      <input
                        type="radio"
                        name="eqconv"
                        checked={convention === c.id}
                        onChange={() => setConvention(c.id)}
                      />
                      {c.label}
                    </label>
                  ))}
                </div>
              </fieldset>
              <p className="muted eq-note">{chosen.note}</p>
            </div>
            <div className="panel-body">
              <EquityCurve
                curve={curve}
                maxDrawdown={dd}
                unitNote={`${stats.trades} closed trades · ${chosen.label} · R`}
              />
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">The rest of the arithmetic</h2>
              </div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <tbody>
                  <tr>
                    <th scope="row">Average win</th>
                    <td className="num pos">{r1(stats.avgWin)}</td>
                    <td className="muted">mean of the {stats.wins} trades that made money</td>
                  </tr>
                  <tr>
                    <th scope="row">Average loss</th>
                    <td className="num neg">{r1(stats.avgLoss)}</td>
                    <td className="muted">mean of the {stats.losses} that lost it</td>
                  </tr>
                  <tr>
                    <th scope="row">Profit factor</th>
                    <td className="num">{stats.profitFactor === null ? '—' : stats.profitFactor.toFixed(2)}</td>
                    <td className="muted">gross R won divided by gross R lost; below 1.00 is a losing record</td>
                  </tr>
                  <tr>
                    <th scope="row">Peak</th>
                    <td className="num">{r1(stats.peak, 1)}</td>
                    <td className="muted">the highest the running total ever reached</td>
                  </tr>
                  <tr>
                    <th scope="row">Currently below peak</th>
                    <td className={`num ${stats.currentDrawdown > 0 ? 'neg' : 'muted'}`}>
                      {stats.currentDrawdown > 0 ? `−${stats.currentDrawdown.toFixed(2)}R` : 'at a high'}
                    </td>
                    <td className="muted">where the curve sits right now against its own best</td>
                  </tr>
                  <tr>
                    <th scope="row">Worst losing streak</th>
                    <td className="num">{stats.worstStreak}</td>
                    <td className="muted">consecutive losers; a scratch does not continue one</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">How to read this</h2>
              </div>
            </div>
            <ul className="panel-body msg-list">
              <li>
                <strong>The two ways of counting do not agree, and that is the point.</strong> On this record{' '}
                {chosen.label} comes to <strong>{r1(stats.net, 1)}</strong> and {other.label} to{' '}
                <strong>{r1(otherNet, 1)}</strong>. Neither is a mistake: {other.label} measures how far the move
                went, {chosen.label} measures what a position taken in thirds actually kept. A strategy can be
                good at finding moves and still not pay, which is exactly what the gap between those two numbers
                is telling you.
              </li>
              <li>
                <strong>R, not pips, because a curve crosses pairs.</strong> The signals page never totals pips
                across pairs — a JPY pip and a EUR/USD pip are different amounts of money. Dividing each result by
                the risk that trade took removes the unit, so a +1R on USD/JPY and a +1R on EUR/USD are the same
                statement and can sit on one line.
              </li>
              <li>
                <strong>Max drawdown is measured from the running peak.</strong> Not from the all-time high to the
                all-time low, which would understate a fall that happened early. It is the worst the curve ever
                actually felt at the time, and the first number to compare against your own tolerance: a record
                that nets {r1(stats.net, 1)} through a {dd === null ? 'flat' : `−${dd.depth.toFixed(1)}R`} hole
                needs the account to survive the hole.
              </li>
              <li>
                <strong>Every signal is counted, including overlapping ones.</strong> Same as the signals page:
                this is the complete record, not a one-position-at-a-time account simulation. Taking every signal
                needs more margin than taking one at a time.
              </li>
              <li>
                <strong>Open trades are not on the curve.</strong> They have no result to add, and marking them at
                the current price would make the line move when the market moves rather than when a trade closes.
              </li>
              <li>
                <strong>Spread is not deducted.</strong> Subtract your own: on a 20-pip stop, a 1-pip spread is
                0.05R per trade, which over {stats.trades} trades is{' '}
                {(stats.trades * 0.05).toFixed(1)}R off the total.
              </li>
            </ul>
          </section>
        </>
      )}
    </main>
  );
}
