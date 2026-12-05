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
