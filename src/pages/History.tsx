/**
 * Signal history — what the scanner recorded while nobody was watching.
 *
 * WHAT MAKES THIS DIFFERENT FROM THE DASHBOARD
 * ────────────────────────────────────────────
 * The dashboard shows what the strategy says about the candles on screen. It
 * is recomputed on every load, so it has no memory: close the tab and the
 * evening's signals are gone. This page shows rows a server-side scanner
 * wrote at the time, including overnight and at the weekend.
 *
 * WHY THE TOTALS ARE PER PAIR AND NEVER MERGED
 * ────────────────────────────────────────────
 * The same reason the backtest flags a mixed selection: a USD/JPY pip is 0.01
 * and a EUR/USD pip is 0.0001, so one overall "net pips" figure would be a
 * sum of unlike things. The database groups by symbol and this page shows it
 * that way — there is deliberately no grand total to misread.
 *
 * WHY THERE IS NO LONGER A 'NO FILL' COLUMN
 * ─────────────────────────────────────────
 * There used to be, and it was a third of the rows. Entry was a resting
 * limit at the EMA and the touch band is wider than the line, so plenty of
 * touches never traded there. The current strategy enters at the signal
 * bar's CLOSE, which is a price that traded by definition, so every recorded
 * signal is a trade. The outcome cannot occur and the column would only ever
 * read zero.
 *
 * WHY THE TABLE HOLDS TWO STRATEGIES AND THIS PAGE SHOWS ONE
 * ─────────────────────────────────────────────────────────
 * Rows written by the retired EMA50-touch strategy are still on disk —
 * they are real observations and deleting them to tidy a schema would be
 * worse than keeping them. /api/signals filters by strategy, so nothing here
 * mixes the two. See db/migrations/0002_ichimoku.sql.
 */
import { useMemo, useState } from 'react';
import { MetricCard } from '../components/MetricCard';
import { entryTag } from '../config/entryLabels';
import { PairResultStrip, summarisePairs } from '../components/PairResultStrip';
import { useSignalHistory, type StoredSignal } from '../hooks/useSignalHistory';
import { formatNumber } from '../lib/format';
import { HISTORY } from '../config/seo';
import { useSeo } from '../hooks/useSeo';

const ROWS = 80;

const pips = (v: number | null, digits = 1) =>
  v === null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

const stamp = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** How a result reads, and which colour it gets. */
const RESULT: Record<StoredSignal['result'], { label: string; tone: string; hint: string }> = {
  open: { label: 'OPEN', tone: '', hint: 'price has not reached the stop or the target yet' },
  tp: { label: 'TP', tone: 'pos', hint: 'closed at the target (single-target rule)' },
  tp1: { label: 'TP1', tone: 'pos', hint: 'first target banked, the remainder stopped' },
  tp2: { label: 'TP2', tone: 'pos', hint: 'two targets banked, the remainder stopped' },
  tp3: { label: 'TP3', tone: 'pos', hint: 'all three targets — fully out in profit' },
  sl: { label: 'SL', tone: 'neg', hint: 'closed at the stop, for the full risk' },
  be: {
    label: 'BE',
    tone: 'muted',
    hint: 'the stop had moved just past the entry: the open profit was given back, the risk was not',
  },
  // Only reachable for rows from the retired strategy, which this page does
  // not request. Kept so an unexpected one renders as itself, not as 'OPEN'.
  nofill: { label: 'NO FILL', tone: 'muted', hint: 'a retired strategy’s resting limit was never reached' },
  expired: { label: 'EXPIRED', tone: 'muted', hint: 'aged out before price decided' },
};

export function History() {
  useSeo(HISTORY);
  const { status, configured, signals, stats, error, reload } = useSignalHistory();
  const [symbol, setSymbol] = useState<string | null>(null);
  const [entry, setEntry] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const symbols = useMemo(() => [...new Set(stats.map((s) => s.symbol))].sort(), [stats]);
  /**
   * One strategy now, so the filter that used to pick between rule sets picks
   * between its two ENTRIES instead. That is the comparison still worth
   * making: the breakout and the pullback share every indicator and almost
   * none of their risk.
   */
  const entries = useMemo(
    () => [...new Set(stats.map((s) => s.entry_type).filter((e): e is string => e !== null))].sort(),
    [stats],
  );
  const filtered = useMemo(
    () =>
      signals.filter(
        (s) => (symbol === null || s.symbol === symbol) && (entry === null || s.entry_type === entry),
      ),
    [signals, symbol, entry],
  );
  const shown = showAll ? filtered : filtered.slice(0, ROWS);

  const pairSummaries = useMemo(() => summarisePairs(signals), [signals]);

  const totals = useMemo(
    () =>
      stats.reduce(
        (a, s) => ({
          total: a.total + s.total,
          open: a.open + s.open,
          closed: a.closed + s.tp + s.sl + s.be,
          expired: a.expired + s.expired,
          wins: a.wins + s.tp,
        }),
        { total: 0, open: 0, closed: 0, expired: 0, wins: 0 },
      ),
    [stats],
  );

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>Signal history</h1>
          <p className="page-sub">
            Every breakout and pullback the scanner recorded, with the ticket it implied and what price did next.
            Written by the server on a schedule, so it keeps running when this page is closed. Pick a pair to see
            just its results. <strong>Three take-profits and one stop</strong>: a third of the position comes off
            at each target, so <strong>TP1</strong> already means the trade took money out of the market, whatever
            the last third did.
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
          <p className="panel-body muted">Loading the history…</p>
        </section>
      )}

      {status === 'ERROR' && <div className="banner error">Could not load the history: {error}</div>}

      {status === 'READY' && !configured && (
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">No database attached yet</h2>
              <span className="panel-sub">
                The scanner and the API are deployed; they just have nowhere to write. Three steps:
              </span>
            </div>
          </div>
          <ol className="panel-body msg-list">
            <li>
              In the Vercel dashboard, open <strong>Storage → Create Database → Neon</strong> and attach it to this
              project. Vercel adds <code>DATABASE_URL</code> to the environment itself.
            </li>
            <li>
              Create the tables: <code>npm run migrate</code> with that <code>DATABASE_URL</code> in your environment.
            </li>
            <li>
              Add a <code>SCANNER_TOKEN</code> to both the Vercel project and the repository&rsquo;s GitHub Actions
              secrets, so the scheduled workflow is allowed to trigger a scan.
            </li>
          </ol>
        </section>
      )}

      {status === 'READY' && configured && signals.length === 0 && (
        <section className="panel">
          <div className="panel-body">
            <p className="muted">
              The database is connected but empty. The scanner writes a row the first time it runs after a bar closes —
              run the <strong>scan</strong> workflow by hand from the repository&rsquo;s Actions tab if you do not want
              to wait for the schedule.
            </p>
          </div>
        </section>
      )}

      {status === 'READY' && configured && signals.length > 0 && (
        <>
          <section className="metric-strip" aria-label="History summary">
            <MetricCard label="Recorded" value={totals.total} hint="signals the scanner has stored" />
            <MetricCard
              label="Resolved or running"
              value={totals.closed + totals.open}
              hint={`${totals.expired} aged out of the candle window`}
            />
            <MetricCard label="Still open" value={totals.open} hint="waiting on price" />
            <MetricCard
              label="Resolved"
              value={totals.closed}
              hint={totals.closed > 0 ? `${((totals.wins / totals.closed) * 100).toFixed(1)}% hit target` : 'none yet'}
            />
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">Recent results, pair by pair</h2>
                <span className="panel-sub">
                  The last dozen outcomes for each pair, oldest first, so a streak looks like one.{' '}
                  <strong>3</strong> / <strong>2</strong> / <strong>1</strong> is how many targets banked,{' '}
                  <strong>=</strong> a scratch at break-even, <strong>×</strong> the full stop. Click a pair to
                  filter everything below to it.
                </span>
              </div>
            </div>
            <div className="panel-body">
              <PairResultStrip pairs={pairSummaries} selected={symbol} onSelect={setSymbol} />
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">By pair, totalled</h2>
                <span className="panel-sub">
                  Net pips is per pair and never summed: a JPY pip and a EUR/USD pip are different amounts of money, so
                  one overall total would be a sum of unlike things. Figures exclude spread.
                </span>
              </div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>ENTRY</th>
                    <th>PAIR</th>
                    <th className="num">RECORDED</th>
                    <th className="num">EXPIRED</th>
                    <th className="num">OPEN</th>
                    <th className="num">TP</th>
                    <th className="num" title="Scratched at break-even — the stop had moved to the entry">
                      BE
                    </th>
                    <th className="num">SL</th>
                    <th className="num">AVG STOP</th>
                    <th className="num">NET PIPS</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.map((s) => (
                    <tr key={`${s.strategy}|${s.entry_type}|${s.symbol}`}>
                      <td className="muted">
                        {entryTag(s.entry_type, s.strategy)}
                      </td>
                      <td>{s.symbol}</td>
                      <td className="num muted">{s.total}</td>
                      <td className="num muted">{s.expired}</td>
                      <td className="num">{s.open}</td>
                      <td className="num pos">{s.tp}</td>
                      <td className="num muted">{s.be}</td>
                      <td className="num neg">{s.sl}</td>
                      <td className="num muted">
                        {s.avg_stop_pips === null ? '—' : s.avg_stop_pips.toFixed(1)}
                      </td>
                      <td
                        className={`num ${(s.net_pips ?? 0) > 0 ? 'pos' : (s.net_pips ?? 0) < 0 ? 'neg' : 'muted'}`}
                      >
                        {pips(s.net_pips, 0)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">Every signal</h2>
                <span className="panel-sub">Newest first, by the bar that pulled back.</span>
              </div>
              {filtered.length > ROWS && (
                <button className="btn btn-ghost" onClick={() => setShowAll((s) => !s)}>
                  {showAll ? `Show first ${ROWS}` : `Show all ${filtered.length}`}
                </button>
              )}
            </div>

            <div className="panel-body history-controls">
              <fieldset className="control-group">
                <legend>Entry</legend>
                <div className="chip-row">
                  <label className={`chip${entry === null ? ' on' : ''}`}>
                    <input type="radio" name="hentry" checked={entry === null} onChange={() => setEntry(null)} />
                    both
                  </label>
                  {entries.map((id) => (
                    <label key={id} className={`chip${entry === id ? ' on' : ''}`}>
                      <input type="radio" name="hentry" checked={entry === id} onChange={() => setEntry(id)} />
                      {entryTag(id, id).toLowerCase()}
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="control-group">
                <legend>Pair</legend>
                <div className="chip-row">
                  <label className={`chip${symbol === null ? ' on' : ''}`}>
                    <input type="radio" name="hsym" checked={symbol === null} onChange={() => setSymbol(null)} />
                    all
                  </label>
                  {symbols.map((s) => (
                    <label key={s} className={`chip${symbol === s ? ' on' : ''}`}>
                      <input type="radio" name="hsym" checked={symbol === s} onChange={() => setSymbol(s)} />
                      {s}
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>BAR</th>
                    <th>ENTRY TYPE</th>
                    <th>PAIR</th>
                    <th>SIDE</th>
                    <th className="num">ENTRY</th>
                    <th className="num">STOP</th>
                    <th className="num" title="The three take-profits, nearest first. A third of the position comes off at each.">
                      TARGETS
                    </th>
                    <th className="num">SCORE</th>
                    <th>RESULT</th>
                    <th className="num">STOP PIPS</th>
                    <th className="num">PIPS</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((s) => {
                    /**
                     * A running trade that has banked a target is shown as
                     * the winner it already is, not as a plain OPEN.
                     *
                     * Once a target fills the exit rule records the trade as
                     * tp<n> whatever happens to the remainder, so "TP1 ·
                     * RUNNING" is a statement of fact rather than a hope —
                     * and the pips beside it are money already out of the
                     * market, not an unrealised mark.
                     */
                    const bankedOpen = s.result === 'open' && (s.targets_hit ?? 0) > 0;
                    const r = bankedOpen
                      ? {
                          label: `TP${s.targets_hit} · RUNNING`,
                          tone: 'pos',
                          hint: `${s.targets_hit} of ${s.targets?.length ?? 3} targets banked; the rest is still in the market`,
                        }
                      : (RESULT[s.result] ?? RESULT.open);
                    /** Realised pips: banked while open, final once closed. */
                    const shownPips = bankedOpen ? s.banked_pips : s.result_pips;
                    return (
                      <tr key={s.id}>
                        <td className="muted">{stamp(s.bar_time)}</td>
                        <td className="muted">
                          {entryTag(s.entry_type, s.strategy)}
                        </td>
                        <td>{s.symbol}</td>
                        <td>
                          {s.direction && (
                            <span className={`tag ${s.direction === 'LONG' ? 'pos' : 'neg'}`}>{s.direction}</span>
                          )}
                        </td>
                        <td className="num">{s.entry === null ? '—' : formatNumber(s.entry, 5)}</td>
                        <td className="num muted">{s.stop_loss === null ? '—' : formatNumber(s.stop_loss, 5)}</td>
                        <td className="num muted">
                          {s.targets && s.targets.length > 0 ? (
                            /* Each target is marked as banked or not, so the
                               row says how far the trade got rather than
                               leaving the reader to compare prices. */
                            <span className="target-list">
                              {s.targets.map((t, n) => (
                                <span
                                  key={t}
                                  className={n < (s.targets_hit ?? 0) ? 'pos' : 'muted'}
                                  title={`TP${n + 1}${n < (s.targets_hit ?? 0) ? ' — banked' : ''}`}
                                >
                                  {formatNumber(t, 5)}
                                </span>
                              ))}
                            </span>
                          ) : s.take_profit === null ? (
                            '—'
                          ) : (
                            formatNumber(s.take_profit, 5)
                          )}
                        </td>
                        <td className="num muted">
                          {s.score === null ? '—' : `${s.score}/${s.checks_total ?? '?'}`}
                        </td>
                        <td>
                          <span className={`tag ${r.tone}`} title={r.hint}>
                            {r.label}
                          </span>
                        </td>
                        <td className="num muted">{s.stop_pips === null ? '—' : s.stop_pips.toFixed(1)}</td>
                        <td
                          className={`num ${(shownPips ?? 0) > 0 ? 'pos' : (shownPips ?? 0) < 0 ? 'neg' : 'muted'}`}
                          title={bankedOpen ? 'Realised on the closed fraction; the rest is still running' : undefined}
                        >
                          {pips(shownPips)}
                        </td>
                      </tr>
                    );
                  })}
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
                <strong>These totals are not the backtest&rsquo;s totals, and should not be compared to them.</strong>{' '}
                The backtest simulates an account: one position at a time, so a signal arriving while a trade is
                already running is skipped. This page records <em>every</em> signal the strategy produced, including
                overlapping ones, because its job is to be a complete record you can filter afterwards rather than a
                tradeable sequence. Taking every signal needs more margin than taking one at a time, and the two
                answer different questions.
              </li>
              <li>
                <strong>Pips exclude spread.</strong> The backtest charges one pip by default because it is asking
                whether the strategy would have made money; this page is recording what price did. Subtract your own
                spread before comparing the two.
              </li>
              <li>
                <strong>&ldquo;Expired&rdquo; means the record ran out, not that the trade did.</strong> Each run
                fetches a fixed window of recent candles. A trade still undecided when its entry bar scrolls out of
                that window can no longer be resolved from the data on hand, so it is retired rather than left open
                for ever. No pip figure is recorded, because none was observed.
              </li>
              <li>
                <strong>Every row here is a trade.</strong> Entry is the signal bar's close, which is a price that
                traded by definition, so there is nothing to miss and no &ldquo;no fill&rdquo; outcome. The previous
                strategy rested a limit at the EMA and about a third of its touches never reached it.
              </li>
              <li>
                <strong>Everything stored already met its strategy's conditions.</strong> The required checks are a
                gate, not a label — a setup that fails one produces no signal, so there is nothing weaker in the
                table to filter for. Every individual check is stored beside the total, so the history can still
                answer WHICH optional one was missing.
              </li>
              <li>
                <strong>A gap in the dates is a gap in the scanner, not in the market.</strong> The schedule runs on
                GitHub Actions, which disables a workflow after 60 days without a commit — the Actions tab is the first
                place to look.
              </li>
            </ul>
          </section>
        </>
      )}
    </main>
  );
}
