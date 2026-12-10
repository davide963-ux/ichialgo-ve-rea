/**
 * Says the scanner is paused, and why.
 *
 * Without it a freeze looks identical to a quiet market: no signals, no
 * explanation, and the one person who knows is the one who set it. Anybody
 * following along deserves to be told the difference between "nothing is
 * setting up" and "we are standing aside for the news".
 *
 * It shows times on the READER's clock, not the operator's and not UTC.
 * Whoever is looking needs to know when it ends for them; UTC is given in
 * brackets because the Telegram posts and the history use it.
 */
import { useMemo } from 'react';
import type { FreezeNotice as Window } from '../hooks/useActiveSignals';
import { useNow } from '../hooks/useNow';

const clock = (seconds: number) =>
  new Date(seconds * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });

const utc = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 16);

/** "today", "tomorrow", or a date, on the reader's calendar. */
function dayWord(seconds: number, nowMs: number): string {
  const d = new Date(seconds * 1000);
  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  const days = Math.floor((d.getTime() - start.getTime()) / 86_400_000);
  if (days <= 0) return '';
  if (days === 1) return ' tomorrow';
  return ` on ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}

export function FreezeNotice({ freezes }: { freezes: Window[] }) {
  // A minute is enough: the banner changes state on window boundaries, and
  // a second-by-second tick would re-render the page for nothing.
  const now = useNow(60_000);
  const nowSeconds = Math.floor(now / 1000);

  const active = useMemo(
    () => freezes.find((w) => nowSeconds >= w.start && nowSeconds < w.end) ?? null,
    [freezes, nowSeconds],
  );
  /** The next one that has not started, soonest first. */
  const next = useMemo(
    () => [...freezes].filter((w) => w.start > nowSeconds).sort((a, b) => a.start - b.start)[0] ?? null,
    [freezes, nowSeconds],
  );

  if (!active && !next) return null;

  const w = active ?? next!;
  const because = w.note ? ` for ${w.note}` : '';

  return (
    <div className={`freeze-notice${active ? ' is-active' : ''}`} role="status">
      <span className="freeze-dot" aria-hidden="true" />
      <span>
        {active ? (
          <>
            <strong>Scanning is paused{because}.</strong> No new trades until{' '}
            <strong>{clock(w.end)}</strong> <span className="muted">({utc(w.end)} UTC)</span>. Open
            trades are unaffected.
          </>
        ) : (
          <>
            <strong>
              Scanning pauses {clock(w.start)}–{clock(w.end)}
              {dayWord(w.start, now)}
              {because}.
            </strong>{' '}
            <span className="muted">
              ({utc(w.start)}–{utc(w.end)} UTC)
            </span>{' '}
            No new trades will be opened in that window.
          </>
        )}
      </span>
    </div>
  );
}
