/**
 * Is the scanner actually running, and should anyone be told it is not?
 *
 * THE FAILURE THIS EXISTS TO MAKE VISIBLE
 * ───────────────────────────────────────
 * If the scanner stops, the site looks exactly like a quiet market: no new
 * signals, no error, nothing on screen that differs from a working day with
 * no setups. That is the worst failure mode a signal product can have,
 * because it is indistinguishable from success and so nobody investigates.
 *
 * The run log (scanner_runs, written by every scan since migration 0001) has
 * always known the answer. Nothing read it back until now.
 *
 * WHY THE VERDICT IS COMPUTED HERE AND NOT ON THE SERVER
 * ─────────────────────────────────────────────────────
 * The API sends a TIMESTAMP and this decides what it means. A server-computed
 * `stale: true` would be frozen into the 15-second response cache and, worse,
 * into any CDN copy — a verdict with a shelf life shorter than the thing
 * caching it. A timestamp compared against the reader's own clock cannot go
 * out of date between the response and the render.
 */

/** The run log's newest row, as /api/signals?open=1 returns it. */
export interface LastScan {
  startedAt: number;
  /** Null while a run is still in flight — or forever, if it died mid-run. */
  finishedAt: number | null;
  /** Null until the run finishes. False means the scan ran and broke. */
  ok: boolean | null;
  scanned: number;
  recorded: number;
  resolved: number;
  /** 'oidc' = the scheduled workflow, 'token' = external cron or curl. */
  source: string | null;
  errorCount: number;
  /** Why it failed, deduplicated and capped by the server. */
  errors?: readonly string[];
}

export type ScanVerdict =
  /** Market is shut. Nothing is expected to run, so nothing is wrong. */
  | 'closed'
  /** Ran recently enough. */
  | 'fresh'
  /** Overdue, but within the range GitHub Actions alone has delivered. */
  | 'late'
  /** Long enough that the trigger should be assumed dead. */
  | 'stale'
  /** The trigger is firing and the scan itself is broken. */
  | 'failing'
  /** Market is open and the scanner has never run at all. */
  | 'never'
  /** No heartbeat in the response — an older deployment, or not loaded yet. */
  | 'unknown';

export interface ScanHealth {
  verdict: ScanVerdict;
  /** Seconds since the last run started, or null when there is no run. */
  ageSeconds: number | null;
  /** True for the verdicts worth putting a warning colour on screen. */
  warn: boolean;
  /** One sentence, for the panel and the pill's tooltip. */
  message: string;
}

/**
 * How long a gap is tolerated before the indicator complains.
 *
 * `late` at 20 minutes: the intended cadence is a 5-minute external cron, so
 * this is three missed firings plus slack — the shortest gap that cannot be
 * a single hiccup. It was 45 minutes when the cron fired every 15; left
 * there it would have been nine missed firings, which is long enough to
 * miss most of a trade.
 *
 * `stale` at 3 hours, unchanged: comfortably longer than any plausible
 * transient, and shorter than the 7.4-hour average the GitHub Actions
 * schedule delivers on its own. That second property is deliberate. With Actions as the only
 * trigger this indicator spends most of its time amber, which is not a
 * miscalibration — it is the measurement that motivated adding a second
 * trigger, finally on screen instead of buried in a workflow comment.
 *
 * `unfinished` at 15 minutes: a scan takes seconds. A run row that has sat
 * open for a quarter of an hour did not finish, so the function died —
 * a timeout or an out-of-memory, which no amount of waiting will resolve.
 */
export const SCAN_THRESHOLDS = {
  lateSeconds: 20 * 60,
  staleSeconds: 3 * 60 * 60,
  unfinishedSeconds: 15 * 60,
} as const;

/**
 * Is the forex market open at this instant?
 *
 * The week runs from Sunday 22:00 UTC to Friday 22:00 UTC — the same window
 * the scan workflow's two cron lines cover.
 *
 * DST IS IGNORED, AND THE ERROR IS DELIBERATELY ONE-SIDED
 * ──────────────────────────────────────────────────────
 * The true open and close track New York, so they sit an hour earlier in
 * northern-hemisphere summer. Using the later boundary year-round means the
 * only hours this can be wrong about are ones it calls CLOSED while trading
 * has in fact begun — so the mistake can only ever suppress a warning for an
 * hour in the thinnest part of the week, never raise a false one. An
 * indicator that cries wolf at the weekend would be switched off, and then
 * it would not be there for the failure it was built for.
 */
export function isForexOpen(atMs: number): boolean {
  const d = new Date(atMs);
  const day = d.getUTCDay(); // 0 Sun … 6 Sat
  const hour = d.getUTCHours();
  if (day === 6) return false; // Saturday, all day
  if (day === 0) return hour >= 22; // Sunday evening open
  if (day === 5) return hour < 22; // Friday evening close
  return true;
}

/**
 * Turn the heartbeat into something sayable.
 *
 * `lastScan === undefined` is NOT the same as `null`: undefined means the
 * response had no such field, which is what a deployment made before this
 * feature existed looks like, and guessing "never run" from a missing field
 * would put a red warning on a perfectly healthy older deploy. Null means
 * the field was present and the table was empty — the scanner really has
 * never run.
 */
export function scanHealth(
  lastScan: LastScan | null | undefined,
  nowMs: number,
): ScanHealth {
  if (lastScan === undefined) {
    return { verdict: 'unknown', ageSeconds: null, warn: false, message: 'Scanner status unavailable.' };
  }

  const open = isForexOpen(nowMs);

  if (lastScan === null) {
    // No run at all. Worth saying while the market is open; at the weekend
    // it is just a scanner that has not been needed yet.
    return open
      ? { verdict: 'never', ageSeconds: null, warn: true, message: 'The scanner has never run.' }
      : { verdict: 'closed', ageSeconds: null, warn: false, message: 'Market closed. The scanner has never run.' };
  }

  const ageSeconds = Math.max(0, Math.floor(nowMs / 1000) - lastScan.startedAt);
  const gap = humanGap(ageSeconds);
  const ago = `${gap} ago`;

  /**
   * A broken scan outranks a stale one, and outranks the market being shut.
   *
   * These are different repairs: a failing scan means the trigger works and
   * the code or the data feed does not, while a stale one means nothing is
   * calling the endpoint. Reporting the gap for a scanner that is being
   * called every 15 minutes and erroring every time would send you to look
   * at the cron, which is the one part that is fine. And a scan that broke
   * on Friday is still broken on Saturday — the market being closed does not
   * repair it, so this check sits above the `closed` short-circuit.
   */
  if (lastScan.ok === false) {
    return {
      verdict: 'failing',
      ageSeconds,
      warn: true,
      /**
       * The REASON, where there is one. "failed (6 errors)" is a number
       * nobody can act on; "Yahoo 429" says which provider to go and look
       * at. The count stays, because six pairs failing is not the same
       * event as one.
       */
      message: `The last scan ran ${ago} and failed${
        lastScan.errorCount > 0 ? ` (${lastScan.errorCount} error${lastScan.errorCount === 1 ? '' : 's'})` : ''
      }.${lastScan.errors?.length ? ` ${lastScan.errors.join(' · ')}` : ''}`,
    };
  }

  if (lastScan.finishedAt === null && ageSeconds > SCAN_THRESHOLDS.unfinishedSeconds) {
    return {
      verdict: 'failing',
      ageSeconds,
      warn: true,
      message: `A scan started ${ago} and never finished.`,
    };
  }

  if (!open) {
    return { verdict: 'closed', ageSeconds, warn: false, message: `Market closed. Last scan ${ago}.` };
  }

  if (ageSeconds > SCAN_THRESHOLDS.staleSeconds) {
    return { verdict: 'stale', ageSeconds, warn: true, message: `No scan for ${gap}. The trigger has stopped.` };
  }
  if (ageSeconds > SCAN_THRESHOLDS.lateSeconds) {
    return { verdict: 'late', ageSeconds, warn: true, message: `Last scan ${ago} — overdue.` };
  }
  return { verdict: 'fresh', ageSeconds, warn: false, message: `Last scan ${ago}.` };
}

/**
 * A bare DURATION — "4 min", "6 h" — with no "ago" on it.
 *
 * The suffix is the caller's, because the messages split two ways: most read
 * as a point in time ("Last scan 6 h ago") but one reads as a length ("No
 * scan for 6 h"), and baking "ago" in here produced "No scan for 6 h ago".
 *
 * Separate from formatAgo in lib/time because this takes seconds already
 * elapsed rather than two timestamps, and because these messages read better
 * without that function's "just now" case.
 */
function humanGap(seconds: number): string {
  if (seconds < 90) return `${seconds}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** Where the trigger that last ran came from, in words. */
export const SCAN_SOURCE_LABEL: Record<string, string> = {
  oidc: 'scheduled workflow',
  token: 'external cron',
};
