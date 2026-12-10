/**
 * Turning the time on the operator's clock into the time the server stores.
 *
 * This is the conversion that was missing. The panel asked for UTC, the
 * first window set in anger was typed from a news calendar in local time,
 * and it sat an hour late: SNB at 08:30 UTC was entered as 09:25, so the
 * signal it was meant to stop — bar closing 09:00 UTC — was never inside it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toUtcParts } from './FreezeWindows';

afterEach(() => vi.restoreAllMocks());

describe('toUtcParts', () => {
  /**
   * The exact case that failed. In UTC+1, SNB at 09:30 on the wall is
   * 08:30 UTC, so a window typed 09:25–10:10 must be stored as 08:25–09:10
   * — which contains the 09:00 bar close the old behaviour let through.
   */
  it('converts the operator s clock to UTC', () => {
    // The test runs in whatever zone the machine is in, so the assertion is
    // made against that zone rather than a hardcoded one.
    const out = toUtcParts('2026-12-10', '09:25');
    expect(out).not.toBe(null);
    const local = new Date(2026, 11, 10, 9, 25, 0);
    expect(`${out!.day}T${out!.time}`).toBe(local.toISOString().slice(0, 16));
  });

  it('keeps the date when the conversion stays on the same day', () => {
    const out = toUtcParts('2026-12-10', '12:00');
    expect(out!.day).toBe(new Date(2026, 11, 10, 12, 0, 0).toISOString().slice(0, 10));
  });

  /** A late-evening window east of UTC rolls into the next UTC day. */
  it('rolls the date when the offset pushes it over midnight', () => {
    const out = toUtcParts('2026-12-10', '23:30');
    const expected = new Date(2026, 11, 10, 23, 30, 0).toISOString();
    expect(out!.day).toBe(expected.slice(0, 10));
    expect(out!.time).toBe(expected.slice(11, 16));
  });

  it('refuses a date or time that is not real', () => {
    expect(toUtcParts('2026-13-45', '09:25')).toBe(null);
    expect(toUtcParts('2026-12-10', '25:00')).toBe(null);
    expect(toUtcParts('2026-12-10', '09:60')).toBe(null);
    expect(toUtcParts('', '')).toBe(null);
    expect(toUtcParts('10/12/2026', '09:25')).toBe(null);
  });

  /** Round-tripping must land back on the same wall-clock time. */
  it('round-trips through UTC', () => {
    for (const t of ['00:00', '08:30', '13:45', '23:59']) {
      const u = toUtcParts('2026-12-10', t)!;
      const back = new Date(`${u.day}T${u.time}:00Z`);
      const hh = String(back.getHours()).padStart(2, '0');
      const mm = String(back.getMinutes()).padStart(2, '0');
      expect(`${hh}:${mm}`, t).toBe(t);
    }
  });
});
