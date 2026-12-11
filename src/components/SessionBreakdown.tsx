/**
 * Which session the scanner's trades fired in, and how each one did.
 *
 * READ-ONLY, AND ENTIRELY IN THE BROWSER
 * ──────────────────────────────────────
 * Every figure comes from rows the admin page has already fetched for the
 * other panels, so this adds no endpoint, no token check and no database
 * work. It is a different cut of the same history, not a new source — which
 * also means it cannot disagree with the signals page.
 *
 * WHY THE SESSION IS TAKEN FROM THE BAR, NOT THE EXIT
 * ──────────────────────────────────────────────────
 * The question is "which session was this trade OPENED in". A trade entered
 * in Tokyo and stopped out in London belongs to Tokyo: the session is a
 * property of the setup, and crediting the result to wherever price happened
 * to resolve it would make the table say nothing about when to trade.
 */
import { useMemo, useState } from 'react';
import {
  SESSIONS,
  sessionAt,
  summariseSessions,
  type SessionId,
} from '../lib/sessions';
import type { StoredSignal } from '../hooks/useSignalHistory';

const pips = (v: number | null, digits = 1) =>
  v === null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

const tone = (v: number) => (v > 0.05 ? 'pos' : v < -0.05 ? 'neg' : 'muted');

const stamp = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** UTC, so a CSV opened in another timezone still says what happened. */
const utcStamp = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');

/**
 * One CSV field.
 *
 * Everything is quoted and every quote inside is doubled. A pair name holds
 * a slash and nothing here holds a comma today, but a note field or a pair
 * with one would silently shift every later column, and a spreadsheet gives
 * no hint that it happened.
 */
const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;

const COLUMNS = [
  'session',
  'bar_time_utc',
  'bar_time_local',
  'symbol',
  'direction',
  'entry_type',
  'entry',
  'stop_loss',
  'stop_pips',
  'target_1',
  'target_2',
  'target_3',
  'targets_hit',
  'result',
  'result_pips',
  'exit_price',
  'exit_at_utc',
  'bars_held',
] as const;

export function toCsv(rows: readonly StoredSignal[]): string {
  const out = [COLUMNS.join(',')];
  for (const r of rows) {
    const t = r.targets ?? [];
    out.push(
      [
        sessionAt(r.bar_time),
        utcStamp(r.bar_time),
        stamp(r.bar_time),
        r.symbol,
        r.direction ?? '',
        r.entry_type ?? '',
        r.entry ?? '',
        r.stop_loss ?? '',
        r.stop_pips === null ? '' : r.stop_pips.toFixed(1),
        t[0] ?? '',
        t[1] ?? '',
        t[2] ?? '',
        r.targets_hit ?? 0,
        r.result,
        r.result_pips === null ? '' : r.result_pips.toFixed(1),
        r.exit_price ?? '',
        r.exit_at === null ? '' : utcStamp(r.exit_at),
        r.bars_held ?? '',
      ]
        .map(cell)
        .join(','),
    );
  }
  // A trailing newline: without it some tools treat the last row as partial.
  return `${out.join('\n')}\n`;
}

/**
 * Hands the browser a file.
 *
 * A BOM in front, because Excel reads a UTF-8 CSV as the system codepage
 * without one and turns the en dashes in this data into mojibake.
 */
function download(name: string, csv: string) {
  const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // Freed on the next tick: revoking synchronously cancels the download in
  // Safari, which has not finished reading the blob when click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

const fileName = (id: SessionId | 'all') =>
  `ichialgo-${id === 'all' ? 'all-sessions' : id.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`;

export function SessionBreakdown({ signals }: { signals: readonly StoredSignal[] }) {
  const [picked, setPicked] = useState<SessionId | null>(null);

  const totals = useMemo(() => summariseSessions(signals), [signals]);
  const bySession = useMemo(() => {
    const m = new Map<SessionId, StoredSignal[]>(SESSIONS.map((s) => [s.id, []]));
    for (const s of signals) m.get(sessionAt(s.bar_time))?.push(s);
    for (const list of m.values()) list.sort((a, b) => b.bar_time - a.bar_time);
    return m;
  }, [signals]);

  const closed = totals.reduce((a, s) => a + s.closed, 0);
  const net = totals.reduce((a, s) => a + s.pips, 0);
  const rows = picked === null ? null : (bySession.get(picked) ?? []);
  const best = totals.filter((s) => s.closed > 0).sort((a, b) => b.pips - a.pips);

  if (signals.length === 0) {
    return (
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2 className="panel-title">By session</h2>
          </div>
        </div>
        <p className="panel-body muted">No signals recorded yet.</p>
      </section>
    );
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">By session</h2>
          <span className="panel-sub">
            Which session each trade <strong>opened</strong> in, by the clock in that market&rsquo;s own city, so
            the boundaries follow daylight saving instead of a fixed UTC table. A trade sits in one session
            only: the London–New York overlap is counted as itself rather than folded into either side.
            Pips are the figures the signals page publishes.
          </span>
        </div>
        <button className="btn btn-ghost" onClick={() => download(fileName('all'), toCsv(signals))}>
          CSV · all {signals.length}
        </button>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>SESSION</th>
              <th className="num">FIRED</th>
              <th className="num">CLOSED</th>
              <th className="num">RECORD</th>
              <th className="num">PIPS</th>
              <th className="num" title="Mean pips per closed trade — the figure that compares sessions">
                AVG
              </th>
              <th>CSV</th>
            </tr>
          </thead>
          <tbody>
            {totals.map((s) => (
              <tr
                key={s.id}
                className={`session-row${picked === s.id ? ' on' : ''}${s.fired === 0 ? ' no-trades' : ''}`}
              >
                <td>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => setPicked(picked === s.id ? null : s.id)}
                    disabled={s.fired === 0}
                    aria-pressed={picked === s.id}
                  >
                    {s.label}
                  </button>
                  <span className="session-hours">{s.hours}</span>
                </td>
                <td className="num muted">{s.fired}</td>
                <td className="num muted">{s.closed}</td>
                <td className="num muted">
                  {s.closed === 0 ? '—' : `${s.wins}W / ${s.losses}L`}
                </td>
                <td className={`num ${tone(s.pips)}`}>{s.closed === 0 ? '—' : pips(s.pips)}</td>
                <td className={`num ${s.average === null ? 'muted' : tone(s.average)}`}>
                  {pips(s.average)}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    disabled={s.fired === 0}
                    onClick={() => download(fileName(s.id), toCsv(bySession.get(s.id) ?? []))}
                  >
                    {s.fired === 0 ? '—' : `↓ ${s.fired}`}
                  </button>
                </td>
              </tr>
            ))}
            <tr className="session-total">
              <td>
                <strong>All sessions</strong>
              </td>
              <td className="num">{signals.length}</td>
              <td className="num">{closed}</td>
              <td className="num muted">—</td>
              <td className={`num ${tone(net)}`}>
                <strong>{pips(net)}</strong>
              </td>
              <td className={`num ${closed > 0 ? tone(net / closed) : 'muted'}`}>
                {closed > 0 ? pips(net / closed) : '—'}
              </td>
              <td />
            </tr>
          </tbody>
        </table>
      </div>

      {best.length > 1 && (
        <p className="panel-body muted session-note">
          Best: <strong>{best[0]!.label}</strong> at {pips(best[0]!.pips)} over {best[0]!.closed} trades.
          Worst: <strong>{best[best.length - 1]!.label}</strong> at {pips(best[best.length - 1]!.pips)} over{' '}
          {best[best.length - 1]!.closed}. A pip is not the same money on every pair, so these totals assume
          one lot size everywhere.
        </p>
      )}

      {rows !== null && (
        <>
          <div className="panel-head session-detail-head">
            <div>
              <h3 className="panel-title">
                {SESSIONS.find((s) => s.id === picked)?.label} · {rows.length} trades
              </h3>
            </div>
            <button className="btn btn-ghost" onClick={() => setPicked(null)}>
              Close
            </button>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>BAR</th>
                  <th>PAIR</th>
                  <th>SIDE</th>
                  <th>ENTRY</th>
                  <th className="num">PRICE</th>
                  <th className="num">STOP</th>
                  <th>RESULT</th>
                  <th className="num">PIPS</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="muted">{stamp(r.bar_time)}</td>
                    <td>{r.symbol}</td>
                    <td>
                      {r.direction && (
                        <span className={`tag ${r.direction === 'LONG' ? 'pos' : 'neg'}`}>{r.direction}</span>
                      )}
                    </td>
                    <td className="muted">{r.entry_type ?? '—'}</td>
                    <td className="num">{r.entry ?? '—'}</td>
                    <td className="num muted">{r.stop_loss ?? '—'}</td>
                    <td className="muted">{r.result.toUpperCase()}</td>
                    <td className={`num ${r.result_pips === null ? 'muted' : tone(r.result_pips)}`}>
                      {pips(r.result_pips)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
