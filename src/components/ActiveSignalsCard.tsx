import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useActiveSignals, type ActiveSignal } from '../hooks/useActiveSignals';
import { formatPrice } from '../lib/format';
import { formatAgo } from '../lib/time';
import { signedPips } from '../lib/pips';
import { useNow } from '../hooks/useNow';
import { entryTag } from '../config/entryLabels';
import { pairToSlug } from '../config/pairs';
import { SCAN_SOURCE_LABEL, scanHealth } from '../lib/scanHealth';

/**
 * What is running right now, in the header, on every page.
 *
 * WHY A COUNT AND NOT JUST A LIST
 * ───────────────────────────────
 * Most of the time the answer is a small number and the number is the whole
 * message: nothing is running, or two things are. The list is what you want
 * only once you have read the count and it was not zero, so it lives behind
 * a click rather than taking up the header permanently.
 *
 * ZERO IS A REAL ANSWER AND IS SHOWN AS ONE
 * ─────────────────────────────────────────
 * "No positions" is information — particularly now, with the history
 * restarted and the first trade not due until Monday. A card that vanished
 * when empty would be indistinguishable from a card that was broken.
 *
 * It does disappear when there is no database at all, because then there is
 * no question being answered, and when the first poll has not landed yet, so
 * the header does not flash a zero that is really "don't know".
 *
 * THE COUNT ALONE CAN LIE, SO THE HEARTBEAT IS HERE TOO
 * ────────────────────────────────────────────────────
 * "0 active" is true both when the market is quiet and when nothing has
 * looked for a signal since Tuesday. Those read identically from the count,
 * and the second is a broken product. So the pill carries the scanner's own
 * freshness as well: amber when the scan is overdue, and the reason in the
 * panel. See lib/scanHealth.ts for what counts as overdue and why.
 */
export function ActiveSignalsCard() {
  const { signals, configured, lastScan } = useActiveSignals();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const now = useNow();

  // Click-away and Escape, so the panel behaves like every other menu.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!configured || signals === null) return null;

  const count = signals.length;
  const health = scanHealth(lastScan, now);

  const go = (s: ActiveSignal) => {
    setOpen(false);
    navigate(`/pair/${pairToSlug(s.symbol)}?tf=${s.timeframe}`);
  };

  return (
    <div className="active-card" ref={box}>
      <button
        type="button"
        className={`active-pill${count > 0 ? ' live' : ''}${health.warn ? ' warn' : ''}`}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((o) => !o)}
        /**
         * The warning takes the tooltip when there is one. A reader hovering
         * an amber pill is asking what the amber means, not how many trades
         * are running — the count is already legible beside the cursor.
         */
        title={
          health.warn
            ? `${health.message} The count below may be out of date.`
            : count === 0
              ? 'Nothing is running. A signal opens one trade per pair.'
              : `${count} trade${count === 1 ? '' : 's'} running`
        }
      >
        {health.warn ? (
          <span className="active-warn-mark" aria-hidden="true">
            !
          </span>
        ) : (
          <span className="active-dot" aria-hidden="true" />
        )}
        <span className="active-count">{count}</span>
        <span className="active-word">active</span>
      </button>

      {open && (
        <div className="active-panel" role="menu">
          <div className="active-panel-head">
            <strong>Active signals</strong>
            <span className="muted">one trade per pair</span>
          </div>

          {/*
            The heartbeat sits above the list, not below it: if the scanner
            is stale then everything under this line is suspect, and a
            caveat printed after the thing it qualifies is a caveat read
            too late. 'unknown' renders nothing — an older deployment that
            cannot answer should not be made to look broken.
          */}
          {health.verdict !== 'unknown' && (
            <p className={`active-heartbeat${health.warn ? ' warn' : ''}`}>
              {health.message}
              {lastScan?.source && SCAN_SOURCE_LABEL[lastScan.source] && (
                <span className="muted"> · {SCAN_SOURCE_LABEL[lastScan.source]}</span>
              )}
            </p>
          )}

          {count === 0 ? (
            <p className="active-empty muted">
              Nothing running. The next signal opens a trade on the pair it fires for, and that pair then stays
              quiet until it reaches a target or its stop.
            </p>
          ) : (
            <ul className="active-list">
              {signals.map((s) => {
                const hit = s.targets_hit ?? 0;
                return (
                  <li key={s.id}>
                    <button type="button" className="active-row" onClick={() => go(s)} role="menuitem">
                      <span className="active-row-top">
                        <strong>{s.symbol}</strong>
                        <span className={`tag ${s.direction === 'LONG' ? 'pos' : 'neg'}`}>{s.direction}</span>
                        {s.entry_type && (
                          <span className="muted">{entryTag(s.entry_type, '')}</span>
                        )}
                      </span>
                      <span className="active-row-bottom muted">
                        <span className="num">{formatPrice(s.symbol, s.entry)}</span>
                        {/* How far it has got. A banked target cannot be
                            lost again, so this is the one number that says
                            whether the trade is already a winner. */}
                        {/*
                          A banked target cannot be given back, so a trade
                          that has reached one is already a winner and the
                          pips on the closed fraction are real. Showing the
                          count without the money was the half-answer.
                        */}
                        <span className={hit > 0 ? 'pos' : 'muted'}>
                          {hit === 0
                            ? 'no target yet'
                            : `TP${hit} banked${
                                s.banked_pips === null ? '' : ` · ${signedPips(s.banked_pips)}`
                              }`}
                        </span>
                        <span>{formatAgo(s.bar_time * 1000, now)}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
