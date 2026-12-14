/**
 * What a settings row is allowed to mean.
 *
 * The column is jsonb and will store any shape at all, so these are the
 * guards between "somebody wrote something odd into a row" and "the
 * scanner stopped trading and nobody noticed".
 */
import { describe, expect, it } from 'vitest';
import { quietAt, readEntries, validateEntries } from './settings.mjs';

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
 * The nightly quiet hours.
 *
 * Anchored to the last three hours of the New York day, not to a wall
 * clock. The DST assertions are the ones that matter: a fixed UTC hour
 * passes every December test and is wrong for half the year.
 */
describe('quietAt', () => {
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  const tirane = (seconds) =>
    new Date(seconds * 1000).toLocaleString('en-GB', {
      timeZone: 'Europe/Tirane', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });

  it('covers 15:00 to 18:00 New York in winter', () => {
    expect(quietAt(at('2026-12-14T19:59:00Z'))).toBeNull();
    expect(quietAt(at('2026-12-14T20:00:00Z'))).not.toBeNull();
    expect(quietAt(at('2026-12-14T21:30:00Z'))).not.toBeNull();
    expect(quietAt(at('2026-12-14T22:59:00Z'))).not.toBeNull();
    // Half-open: 18:00 New York is out, the same rule frozenAt uses.
    expect(quietAt(at('2026-12-14T23:00:00Z'))).toBeNull();
  });

  it('follows New York into summer time, an hour earlier in UTC', () => {
    expect(quietAt(at('2027-07-15T18:59:00Z'))).toBeNull();
    expect(quietAt(at('2027-07-15T19:00:00Z'))).not.toBeNull();
    expect(quietAt(at('2027-07-15T21:59:00Z'))).not.toBeNull();
    expect(quietAt(at('2027-07-15T22:00:00Z'))).toBeNull();
  });

  /**
   * What the operator actually asked for: 21:00 to midnight on their own
   * clock. It is the same window all but three weeks a year, because
   * Europe and the US both keep DST and the six-hour gap holds.
   */
  it('reads as 21:00 to 00:00 in Tirane, in December and in July', () => {
    for (const [open_, shut] of [['2026-12-14T20:00:00Z', '2026-12-14T23:00:00Z'],
                                 ['2027-07-15T19:00:00Z', '2027-07-15T22:00:00Z']]) {
      expect(quietAt(at(open_)), open_).not.toBeNull();
      expect(tirane(at(open_))).toBe('21:00');
      expect(quietAt(at(shut)), shut).toBeNull();
      expect(tirane(at(shut))).toBe('00:00');
    }
  });

  it('is three hours long, not one', () => {
    // The 23:00-00:00 version missed the two hours before it, which is
    // where the thin-volume signals were coming from.
    let frozen = 0;
    const start = at('2026-12-14T00:00:00Z');
    for (let m = 0; m < 1440; m += 30) if (quietAt(start + m * 60)) frozen += 1;
    expect(frozen).toBe(6); // six 30-minute bars = three hours
  });

  /**
   * The three weeks a year the two zones disagree, because the US moves on
   * the second Sunday of March and the EU on the last.
   */
  it('stays on the New York clock in the weeks the EU and US disagree', () => {
    const mid = at('2027-03-20T19:00:00Z'); // 15:00 New York, already on DST
    expect(quietAt(mid)).not.toBeNull();
    expect(tirane(mid)).toBe('20:00');
  });

  it('marks itself, so a run log can tell it from an operator freeze', () => {
    const w = quietAt(at('2026-12-14T20:00:00Z'));
    expect(w).toMatchObject({ quiet: true });
    expect(w.note).toContain('quiet hours');
    expect(w).toHaveProperty('from');
    expect(w).toHaveProperty('to');
  });

  it('answers null for a time it cannot read rather than throwing', () => {
    expect(quietAt(Number.NaN)).toBeNull();
    expect(quietAt(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('applies every day, including the Sunday open', () => {
    // 2026-12-13 is a Sunday; the week opens at 22:00 UTC, inside the window.
    expect(quietAt(at('2026-12-13T22:00:00Z'))).not.toBeNull();
    for (const day of ['14', '15', '16', '17', '18']) {
      expect(quietAt(at(`2026-12-${day}T20:00:00Z`)), day).not.toBeNull();
    }
  });
});
