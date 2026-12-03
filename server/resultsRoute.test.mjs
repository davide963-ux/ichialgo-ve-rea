/**
 * /api/results at the HTTP boundary.
 *
 * The renderer is covered in resultsRender.test.mjs. What is pinned here is
 * the parsing — because a date this route misreads produces a perfectly
 * good picture OF THE WRONG DAY, posted to a group under a caption naming
 * the day the reader asked for.
 */
import { describe, expect, it } from 'vitest';
import { anchorFor } from '../api/results.js';

describe('anchorFor', () => {
  it('reads a real date as midday UTC, so rounding cannot shift the day', () => {
    expect(new Date(anchorFor('2026-12-01')).toISOString()).toBe('2026-12-01T12:00:00.000Z');
    expect(new Date(anchorFor('2026-01-31')).toISOString()).toBe('2026-01-31T12:00:00.000Z');
  });

  it('defaults to now when no date is given', () => {
    for (const empty of [undefined, null, '']) {
      const at = anchorFor(empty);
      expect(Math.abs(at - Date.now()), String(empty)).toBeLessThan(5000);
    }
  });

  /**
   * Date.parse would happily roll '2026-13-45' into 2027. A picture
   * quietly reporting a different day than the one asked for is worse than
   * an error, so the round trip through Date is checked rather than
   * trusted.
   */
  it('refuses a date that is not real, including ones Date would roll over', () => {
    for (const bad of ['2026-13-01', '2026-02-30', '2026-00-10', '2026-12-32', '2026-12-00']) {
      expect(anchorFor(bad), bad).toBeNull();
    }
  });

  it('refuses anything that is not YYYY-MM-DD', () => {
    for (const bad of ['01-12-2026', '2026/12/01', '20261201', 'today', '2026-12-1', 'x']) {
      expect(anchorFor(bad), bad).toBeNull();
    }
  });

  it('accepts a leap day that exists and refuses one that does not', () => {
    expect(anchorFor('2028-02-29')).not.toBeNull();
    expect(anchorFor('2027-02-29')).toBeNull();
  });
});
