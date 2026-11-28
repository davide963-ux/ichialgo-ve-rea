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
import type { LastScan } from '../lib/scanHealth';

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
  /**
   * The scanner's last run.
   *
   * THREE STATES, ALL DIFFERENT, NONE COLLAPSIBLE
   * ─────────────────────────────────────────────
   *   undefined — no heartbeat in the response. Either nothing has been
   *               fetched yet, or this is a deployment from before the run
   *               log was read back. Not a fault.
   *   null      — the field was there and the table is empty: the scanner
   *               genuinely has never run.
   *   LastScan  — it ran, and this is when and how it went.
   *
   * Flattening undefined into null would make every older deployment, and
   * the first second of every page load, claim the scanner is dead.
   */
  lastScan: LastScan | null | undefined;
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
 * Exported for its own test, and defensive for the same reason
 * `toActiveSignal` is: these fields are coerced server-side in `lastRun`,
 * but a number arriving as a string would make `startedAt` NaN, and NaN
 * compares false against every threshold — which would read as 'fresh'.
 * A heartbeat that fails safe by claiming health is worse than none.
 */
export const toLastScan = (r: Record<string, unknown>): LastScan => {
  const num = (v: unknown, fallback = 0): number => {
    const x = Number(v);
    return Number.isFinite(x) ? x : fallback;
  };
  return {
    startedAt: num(r.startedAt),
    finishedAt: r.finishedAt === null || r.finishedAt === undefined ? null : num(r.finishedAt),
    ok: r.ok === null || r.ok === undefined ? null : Boolean(r.ok),
    scanned: num(r.scanned),
    recorded: num(r.recorded),
    resolved: num(r.resolved),
    source: r.source === null || r.source === undefined ? null : String(r.source),
    errorCount: num(r.errorCount),
  };
};

/**
 * `everyMs` is 60s rather than something eager. A 30M bar closes twice an
 * hour and the scanner runs on GitHub's schedule, which is late and
 * irregular — so a faster poll would be asking a question whose answer
 * cannot have changed.
 */
export function useActiveSignals(everyMs = 60_000): ActiveState {
  const [signals, setSignals] = useState<ActiveSignal[] | null>(null);
  const [configured, setConfigured] = useState(true);
  const [lastScan, setLastScan] = useState<LastScan | null | undefined>(undefined);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/signals?open=1', { headers: { accept: 'application/json' } });
      if (!res.ok) return; // keep the last good answer
      const body = (await res.json()) as {
        configured?: boolean;
        open?: Record<string, unknown>[];
        lastScan?: Record<string, unknown> | null;
      };
      if (!alive.current) return;
      setConfigured(body.configured !== false);
      if (Array.isArray(body.open)) setSignals(body.open.map(toActiveSignal));
      /**
       * `in` rather than a truthiness check, so a response that carries
       * `lastScan: null` (new deployment, empty run log) is distinguishable
       * from one that carries no such key at all (older deployment). The
       * first is a real answer worth showing; the second must stay quiet.
       */
      if ('lastScan' in body) {
        setLastScan(body.lastScan ? toLastScan(body.lastScan) : null);
      }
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

  return { signals, configured, lastScan, reload: load };
}
