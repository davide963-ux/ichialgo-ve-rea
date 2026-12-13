/**
 * What a settings row is allowed to mean.
 *
 * The column is jsonb and will store any shape at all, so these are the
 * guards between "somebody wrote something odd into a row" and "the
 * scanner stopped trading and nobody noticed".
 */
import { describe, expect, it } from 'vitest';
import { readEntries, rolloverAt, validateEntries } from './settings.mjs';

describe('readEntries', () => {
  it('reads a well-formed row', () => {
    expect(readEntries({ breakout: true, pullback: false })).toEqual({ breakout: true, pullback: false });
    expect(readEntries({ breakout: false, pullback: true })).toEqual({ breakout: false, pullback: true });
  });

  /**
   * THE FALLBACK THAT MATTERS.
   *
   * A missing row is the normal state: nothing is seeded, because a seeded
   * copy of the defaults is a second place claiming to say what the system
   * does, and the two disagree the first time a default changes.
   */
  it('is both entries on when there is no row', () => {
    expect(readEntries(null)).toEqual({ breakout: true, pullback: true });
    expect(readEntries(undefined)).toEqual({ breakout: true, pullback: true });
  });

  /**
   * Anything that is not an explicit `false` means on. A typo in a settings
   * row must not be able to stop the scanner trading — that failure looks
   * exactly like a quiet market and could run for days.
   */
  it('treats anything that is not an explicit false as on', () => {
    for (const odd of ['yes', 42, [], 'false', {}, { breakout: 'no' }, { pullback: null }]) {
      const out = readEntries(odd);
      expect(out.breakout || out.pullback, JSON.stringify(odd)).toBe(true);
    }
    expect(readEntries({ breakout: 'false' })).toEqual({ breakout: true, pullback: true });
  });

  it('switches off only what is written as false', () => {
    expect(readEntries({ pullback: false })).toEqual({ breakout: true, pullback: false });
  });
});

describe('validateEntries', () => {
  it('accepts either one on, or both', () => {
    expect(validateEntries({ breakout: true, pullback: true })).toEqual({ breakout: true, pullback: true });
    expect(validateEntries({ breakout: true, pullback: false })).toEqual({ breakout: true, pullback: false });
    expect(validateEntries({ breakout: false, pullback: true })).toEqual({ breakout: false, pullback: true });
  });

  /**
   * Refusing both-off is the point. A scanner that cannot produce a signal
   * is not a configuration: it presents as the market having gone quiet,
   * and whoever set it has no way to tell the difference a week later.
   */
  it('refuses to switch both off', () => {
    expect(validateEntries({ breakout: false, pullback: false })).toBeNull();
  });

  it('refuses anything that is not a pair of booleans', () => {
    for (const bad of [null, undefined, 'both', 7, [], { breakout: 'true', pullback: 'true' }]) {
      expect(validateEntries(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('normalises rather than trusting, so only true is true', () => {
    expect(validateEntries({ breakout: 1, pullback: true })).toEqual({ breakout: false, pullback: true });
  });
});

/**
 * The nightly rollover blackout.
 *
 * Anchored to 17:00 New York because that is what widens the spread, not to
 * a wall clock. The DST assertions are the ones that matter: a fixed UTC
 * hour passes every December test and is wrong for half the year.
 */
describe('rolloverAt', () => {
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  const tirane = (seconds) =>
    new Date(seconds * 1000).toLocaleString('en-GB', {
      timeZone: 'Europe/Tirane', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });

  it('blocks the hour from 17:00 New York, in winter', () => {
    expect(rolloverAt(at('2026-12-13T21:59:00Z'))).toBeNull();
    expect(rolloverAt(at('2026-12-13T22:00:00Z'))).not.toBeNull();
    expect(rolloverAt(at('2026-12-13T22:30:00Z'))).not.toBeNull();
    // Half-open: 18:00 New York is out, the same rule frozenAt uses.
    expect(rolloverAt(at('2026-12-13T23:00:00Z'))).toBeNull();
  });

  it('follows New York into summer time, an hour earlier in UTC', () => {
    expect(rolloverAt(at('2027-07-15T20:59:00Z'))).toBeNull();
    expect(rolloverAt(at('2027-07-15T21:00:00Z'))).not.toBeNull();
    expect(rolloverAt(at('2027-07-15T21:59:00Z'))).not.toBeNull();
    expect(rolloverAt(at('2027-07-15T22:00:00Z'))).toBeNull();
  });

  /**
   * What the operator actually asked for: 23:00 on their own clock. It is
   * the same hour almost all year because Europe and the US both keep DST,
   * so the six-hour gap holds.
   */
  it('lands on 23:00 in Tirane in both December and July', () => {
    for (const iso of ['2026-12-13T22:00:00Z', '2027-07-15T21:00:00Z']) {
      expect(rolloverAt(at(iso)), iso).not.toBeNull();
      expect(tirane(at(iso)), iso).toBe('23:00');
    }
  });

  /**
   * The three weeks a year the two zones disagree, because the US moves on
   * the second Sunday of March and the EU on the last. The window stays on
   * the rollover and reads an hour earlier locally — a 23:00 local window
   * would be the thing that had drifted off the spread.
   */
  it('stays on the rollover in the weeks the EU and US clocks disagree', () => {
    // 2027-03-20: US already on DST, the EU not yet.
    const mid = at('2027-03-20T21:00:00Z');
    expect(rolloverAt(mid)).not.toBeNull();
    expect(tirane(mid)).toBe('22:00');
    // And the local 23:00 that day is NOT blocked, because it is not the rollover.
    expect(rolloverAt(at('2027-03-20T22:00:00Z'))).toBeNull();
  });

  it('marks itself as the rollover, so a run log can tell it from an operator freeze', () => {
    const w = rolloverAt(at('2026-12-13T22:00:00Z'));
    expect(w).toMatchObject({ rollover: true });
    expect(w.note).toContain('rollover');
    expect(w).toHaveProperty('from');
    expect(w).toHaveProperty('to');
  });

  it('answers null for a time it cannot read rather than throwing', () => {
    expect(rolloverAt(Number.NaN)).toBeNull();
    expect(rolloverAt(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('blocks every day, including the Sunday open', () => {
    // 2026-12-13 is a Sunday; the week opens at 22:00 UTC, inside the window.
    expect(rolloverAt(at('2026-12-13T22:00:00Z'))).not.toBeNull();
    for (const day of ['14', '15', '16', '17', '18']) {
      expect(rolloverAt(at(`2026-12-${day}T22:00:00Z`)), day).not.toBeNull();
    }
  });
});
