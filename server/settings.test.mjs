/**
 * What a settings row is allowed to mean.
 *
 * The column is jsonb and will store any shape at all, so these are the
 * guards between "somebody wrote something odd into a row" and "the
 * scanner stopped trading and nobody noticed".
 */
import { describe, expect, it } from 'vitest';
import { readEntries, validateEntries } from './settings.mjs';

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
