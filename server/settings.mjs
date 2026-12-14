/**
 * Operator settings, and what they are allowed to be.
 *
 * The settings table is jsonb and will store any shape at all, so the
 * meaning lives here: one place that reads a row, decides whether it makes
 * sense, and falls back to the code's own defaults when it does not.
 *
 * That fallback is the point. A malformed or half-written row must leave
 * the scanner running the documented strategy, not running nothing — a
 * typo in a settings row is not a reason to stop trading.
 */
import { ICHIMOKU } from './strategy.bundle.mjs';

export const ENTRIES_KEY = 'entries';

/**
 * Which entries may open a trade, from whatever the row holds.
 *
 * Both default to ON, taken from ICHIMOKU rather than written again, so
 * there is one answer to "what does this do out of the box".
 *
 * Anything that is not an explicit `false` is treated as on. A missing key,
 * a null, a string, a row someone wrote by hand — all of them mean "not
 * switched off", because the failure that matters is a scanner silently
 * trading nothing.
 */
export function readEntries(value) {
  const base = ICHIMOKU.entries;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ...base };
  return {
    breakout: value.breakout === false ? false : true,
    pullback: value.pullback === false ? false : true,
  };
}

/**
 * What may be written. Returns the normalised value, or null to refuse.
 *
 * Refuses turning BOTH off. That is not a configuration, it is a scanner
 * that cannot produce a signal, and it would present as the market having
 * gone quiet rather than as a setting somebody left switched off.
 */
export function validateEntries(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const breakout = input.breakout === true;
  const pullback = input.pullback === true;
  if (!breakout && !pullback) return null;
  return { breakout, pullback };
}

/** Where the operator's freeze windows live in `settings`. */
export const FREEZES_KEY = 'freezes';

/** The most windows that may be stored, so the row cannot grow without end. */
export const MAX_FREEZES = 40;

/**
 * Freeze windows: times the scanner must not open a new trade.
 *
 * Entered by hand each morning against the day's calendar — NFP at 14:30
 * becomes a window from 14:25 to 15:35. Several per day, because a day can
 * have several releases.
 *
 * EVERY WINDOW CARRIES A DATE, AND THAT IS THE WHOLE SAFETY PROPERTY
 * ──────────────────────────────────────────────────────────────────
 * A window stored as "14:25 to 15:35" with no date would freeze that hour
 * EVERY day, for ever, and the failure is invisible: the scanner simply
 * stops taking trades in the afternoon and nothing says why. So a window is
 * an absolute span of time, it belongs to one day, and it expires on its
 * own. Forgetting to remove yesterday's entry costs nothing.
 *
 * Times are UTC, like everything else the system reports.
 */
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Epoch seconds for a `YYYY-MM-DD` and `HH:MM` read as UTC, or null. */
export function windowInstant(day, time) {
  const d = DATE.exec(String(day ?? ''));
  const t = HHMM.exec(String(time ?? ''));
  if (!d || !t) return null;
  const [y, mo, dd] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const at = Date.UTC(y, mo - 1, dd, Number(t[1]), Number(t[2]), 0);
  const back = new Date(at);
  // Date.UTC rolls 2026-13-45 over into next year rather than refusing it.
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== dd) return null;
  return Math.floor(at / 1000);
}

/**
 * Check one window from the admin page.
 *
 * Returns the stored shape or a reason. A window that ends before it starts
 * is refused rather than normalised: it means the operator typed something
 * they did not mean, and silently swapping the ends would freeze a span
 * nobody asked for.
 *
 * A window may cross midnight only by being given an explicit end date, so
 * `to` carries its own day. 22:00 to 02:00 on one date is a mistake, not a
 * five-hour overnight freeze.
 */
export function validateFreeze(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, why: 'Not a window.' };
  const day = String(input.day ?? '').trim();
  const from = String(input.from ?? '').trim();
  const to = String(input.to ?? '').trim();
  const endDay = String(input.endDay ?? day).trim();
  const note = String(input.note ?? '').trim().slice(0, 80);

  const start = windowInstant(day, from);
  const end = windowInstant(endDay, to);
  if (start === null) return { ok: false, why: 'Start must be a real date and a time as HH:MM.' };
  if (end === null) return { ok: false, why: 'End must be a real date and a time as HH:MM.' };
  if (end <= start) return { ok: false, why: 'The window must end after it starts.' };
  // A freeze is a pause, not a holiday. Anything longer is a typo.
  if (end - start > 12 * 3600) return { ok: false, why: 'A window cannot be longer than 12 hours.' };

  return { ok: true, window: { day, from, to, ...(endDay !== day ? { endDay } : {}), ...(note ? { note } : {}), start, end } };
}

/** Read the stored windows, dropping anything that is not a usable one. */
export function readFreezes(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    const checked = validateFreeze(raw);
    if (checked.ok) out.push(checked.window);
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Check a whole list from the admin page.
 *
 * Windows that ended before `now` are dropped on save: they are yesterday's
 * notes, and keeping them would grow the row for ever and clutter the page.
 * Returns `{ ok, windows }` or `{ ok: false, error }`.
 */
export function validateFreezes(input, now = Date.now()) {
  if (!Array.isArray(input)) return { ok: false, error: 'Expected a list of windows.' };
  if (input.length > MAX_FREEZES) return { ok: false, error: `No more than ${MAX_FREEZES} windows.` };
  const nowSeconds = Math.floor(now / 1000);
  const windows = [];
  for (const raw of input) {
    const checked = validateFreeze(raw);
    if (!checked.ok) return { ok: false, error: checked.why };
    if (checked.window.end <= nowSeconds) continue; // already over
    windows.push(checked.window);
  }
  windows.sort((a, b) => a.start - b.start);
  return { ok: true, windows };
}

/**
 * Is `atSeconds` inside any window?
 *
 * Half-open at the end — a window to 15:35 stops applying at 15:35:00 — so
 * two windows that meet do not both claim the instant between them.
 */
export function frozenAt(windows, atSeconds) {
  return (Array.isArray(windows) ? windows : []).find((w) => atSeconds >= w.start && atSeconds < w.end) ?? null;
}

/**
 * THE QUIET HOURS
 *
 * No new trade is recorded in the last three hours of the New York day.
 * Two reasons, and they stack:
 *
 *   The market thins out. London has been shut for hours, New York is
 *   winding down, and the volume behind a 30-minute bar gets small enough
 *   that the Ichimoku lines are reading noise. The signals that come out of
 *   it are the ones the operator calls nonsense.
 *
 *   Then the spread blows out across the daily rollover at the end of it.
 *   A signal taken there is quoted at a price nobody could have got: the
 *   ticket says the bar's close and the fill is several pips worse on entry
 *   and several worse again on the way out, against a median stop of about
 *   20 pips.
 *
 * WHY IT IS ANCHORED TO NEW YORK AND NOT TO A WALL CLOCK
 *
 * Asked for as "21:00 to 00:00 my time", and in Tirane that is exactly
 * 15:00 to 18:00 in New York, in winter and in summer alike: Europe and the
 * US both keep daylight saving and both move by an hour, so the six-hour
 * gap between the two zones holds all year.
 *
 * It comes apart only in the fortnight either side, because the two move on
 * DIFFERENT DATES — the US on the second Sunday of March and the first of
 * November, the EU on the last Sunday of March and of October. In those
 * three weeks the window reads an hour earlier on the Tirane clock, and it
 * is the local clock that has drifted off the market, not this.
 *
 * Anchoring here also keeps the end of the window pinned to the rollover,
 * which is a fact about the market rather than about anybody's evening.
 *
 * It is NOT an operator freeze. Those are typed in each morning against the
 * day's calendar and expire; this one is always on, so it lives in code
 * rather than in the settings table.
 */
export const QUIET_ZONE = 'America/New_York';
/** Inclusive start, exclusive end, on that zone's clock. 15:00 to 18:00. */
export const QUIET_FROM = 15;
export const QUIET_TO = 18;

/** One formatter per zone: building one per call is the expensive part. */
const HOUR_FORMATTERS = new Map();

/**
 * The hour of day in a zone, as a fraction.
 *
 * `hourCycle: 'h23'` and not `hour12: false` — the latter is specified to
 * yield "24" for midnight in some implementations, which would read as an
 * hour past the end of any window instead of the start of the day.
 */
function hourIn(atSeconds, zone) {
  if (!Number.isFinite(atSeconds)) return null;
  let fmt = HOUR_FORMATTERS.get(zone);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    HOUR_FORMATTERS.set(zone, fmt);
  }
  const parts = fmt.formatToParts(new Date(atSeconds * 1000));
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? NaN);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? NaN);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return (h % 24) + m / 60;
}

/**
 * The quiet window `atSeconds` falls in, shaped like an operator freeze so
 * the scanner can report both the same way, or null.
 *
 * Half-open at the end, the same rule frozenAt uses: 18:00 in New York is
 * out of the window, not in it.
 */
export function quietAt(atSeconds, zone = QUIET_ZONE) {
  const h = hourIn(atSeconds, zone);
  if (h === null || h < QUIET_FROM || h >= QUIET_TO) return null;
  return { from: `${QUIET_FROM}:00`, to: `${QUIET_TO}:00`, note: 'quiet hours — thin volume, wide spread', quiet: true };
}
