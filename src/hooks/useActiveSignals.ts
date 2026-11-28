/**
 * The trades running right now, for the header card.
 *
 * WHY THIS IS NOT useSignalHistory
 * ────────────────────────────────
 * The history hook pulls 200–300 rows for a page somebody chose to open.
 * This one is mounted on EVERY page, so it asks a different question —
 * `?open=1`, which returns one row per pair at most — and polls on a timer
 * the history page does not need.
 *
 * It is also deliberately quiet about failure. A header ornament that turns
 * into an error banner because the database is briefly unreachable is worse
 * than one that simply says nothing, so a failed poll keeps the last good
 * answer and the card hides itself until there is something to show.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

/** A trade still in the market, as the API returns it. */
export interface ActiveSignal {
  id: string;
  symbol: string;
  timeframe: string;
  direction: 'LONG' | 'SHORT';
  entry: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  targets: number[] | null;
  /** How many of the three have already banked a third of the position. */
  targets_hit: number | null;
  break_even: number | null;
  entry_type: string | null;
  bar_time: number;
}

export interface ActiveState {
  /** Null until the first answer arrives — different from "none running". */
  signals: ActiveSignal[] | null;
  /** False when no database is attached: the card then renders nothing. */
  configured: boolean;
  reload: () => void;
}

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

/**
 * Exported for its own test. Postgres sends `double precision` over JSON as
 * a STRING, so every number here goes through a coercion that has to cope
 * with both — and a silent NaN in `entry` would render as a blank price
 * rather than as an error.
 */
export const toActiveSignal = (r: Record<string, unknown>): ActiveSignal => ({
  id: String(r.id),
  symbol: String(r.symbol),
  timeframe: String(r.timeframe),
  direction: r.direction === 'SHORT' ? 'SHORT' : 'LONG',
  entry: n(r.entry),
  stop_loss: n(r.stop_loss),
  take_profit: n(r.take_profit),
  targets: Array.isArray(r.targets) ? r.targets.map(Number).filter(Number.isFinite) : null,
  targets_hit: n(r.targets_hit),
  break_even: n(r.break_even),
  entry_type: r.entry_type == null ? null : String(r.entry_type),
  bar_time: n(r.bar_time) ?? 0,
});

/**
 * `everyMs` is 60s rather than something eager. A 30M bar closes twice an
 * hour and the scanner runs on GitHub's schedule, which is late and
 * irregular — so a faster poll would be asking a question whose answer
 * cannot have changed.
 */
export function useActiveSignals(everyMs = 60_000): ActiveState {
  const [signals, setSignals] = useState<ActiveSignal[] | null>(null);
  const [configured, setConfigured] = useState(true);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/signals?open=1', { headers: { accept: 'application/json' } });
      if (!res.ok) return; // keep the last good answer
      const body = (await res.json()) as { configured?: boolean; open?: Record<string, unknown>[] };
      if (!alive.current) return;
      setConfigured(body.configured !== false);
      if (Array.isArray(body.open)) setSignals(body.open.map(toActiveSignal));
    } catch {
      // Ambient chrome: a dropped poll is not worth telling anyone about.
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    const timer = setInterval(() => void load(), everyMs);
    /**
     * A tab left open overnight should not show yesterday's positions the
     * moment it is looked at again, so returning to it refetches rather than
     * waiting out the rest of the interval.
     */
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => {
      alive.current = false;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [load, everyMs]);

  return { signals, configured, reload: load };
}
