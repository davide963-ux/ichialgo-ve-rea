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
