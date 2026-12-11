/**
 * Session boundaries.
 *
 * The assertions that matter are the DST ones. A fixed UTC table passes
 * every winter test and is wrong for five months of the year, so each
 * market is checked on a January date AND a July one.
 */
import { describe, expect, it } from 'vitest';
import { isOpen, sessionAt, summariseSessions, SESSIONS } from './sessions';

/** A UTC moment, in epoch seconds. */
const utc = (y: number, m: number, d: number, h: number, min = 0) =>
  Math.floor(Date.UTC(y, m - 1, d, h, min) / 1000);

describe('isOpen', () => {
  it('keeps London on UTC in winter and UTC+1 in summer', () => {
    // 08:00 London is 08:00 UTC in January, 07:00 UTC in July.
    expect(isOpen(utc(2026, 1, 14, 8), 'london')).toBe(true);
    expect(isOpen(utc(2026, 1, 14, 7, 59), 'london')).toBe(false);
    expect(isOpen(utc(2026, 7, 15, 7), 'london')).toBe(true);
    expect(isOpen(utc(2026, 7, 15, 6, 59), 'london')).toBe(false);
  });

  it('keeps New York on UTC−5 in winter and UTC−4 in summer', () => {
    expect(isOpen(utc(2026, 1, 14, 13), 'newYork')).toBe(true);
    expect(isOpen(utc(2026, 1, 14, 12, 59), 'newYork')).toBe(false);
    expect(isOpen(utc(2026, 7, 15, 12), 'newYork')).toBe(true);
    expect(isOpen(utc(2026, 7, 15, 11, 59), 'newYork')).toBe(false);
  });

  it('leaves Tokyo on UTC+9 all year, because Japan keeps no daylight saving', () => {
    for (const month of [1, 7]) {
      expect(isOpen(utc(2026, month, 14, 0), 'tokyo')).toBe(true); // 09:00 JST
      expect(isOpen(utc(2026, month, 14, 23, 59), 'tokyo')).toBe(false);
      expect(isOpen(utc(2026, month, 14, 9), 'tokyo')).toBe(false); // 18:00 JST
    }
  });

  it('flips Sydney the other way, because its summer is January', () => {
    // 07:00 Sydney is 20:00 UTC in January (UTC+11), 21:00 UTC in July (UTC+10).
    expect(isOpen(utc(2026, 1, 14, 20), 'sydney')).toBe(true);
    expect(isOpen(utc(2026, 1, 14, 19, 59), 'sydney')).toBe(false);
    expect(isOpen(utc(2026, 7, 15, 21), 'sydney')).toBe(true);
    expect(isOpen(utc(2026, 7, 15, 20, 59), 'sydney')).toBe(false);
  });

  it('is closed at the far end of the range, not open on both edges', () => {
    expect(isOpen(utc(2026, 1, 14, 16, 59), 'london')).toBe(true);
    expect(isOpen(utc(2026, 1, 14, 17), 'london')).toBe(false);
  });
});

describe('sessionAt', () => {
  it('walks a December weekday through the day', () => {
    const day = (h: number) => sessionAt(utc(2026, 12, 10, h));
    expect(day(2)).toBe('tokyo');
    expect(day(8)).toBe('london');
    expect(day(12)).toBe('london');
    expect(day(13)).toBe('overlap');
    expect(day(16)).toBe('overlap');
    expect(day(17)).toBe('newYork');
    expect(day(21)).toBe('newYork');
    expect(day(22)).toBe('sydney');
  });

  it('moves the same boundaries in July, when London and New York have shifted', () => {
    const day = (h: number) => sessionAt(utc(2026, 7, 15, h));
    expect(day(7)).toBe('london');
    expect(day(11)).toBe('london');
    expect(day(12)).toBe('overlap'); // NY opens an hour earlier in UTC
    expect(day(16)).toBe('newYork'); // London has shut
  });

  it('calls the London and New York overlap its own session, not either side', () => {
    // 13:00 UTC in December: London open until 17:00, New York open from 13:00.
    expect(isOpen(utc(2026, 12, 10, 14), 'london')).toBe(true);
    expect(isOpen(utc(2026, 12, 10, 14), 'newYork')).toBe(true);
    expect(sessionAt(utc(2026, 12, 10, 14))).toBe('overlap');
  });

  it('prefers London over Tokyo where the two meet', () => {
    // 08:00 UTC in December is 17:00 Tokyo and 08:00 London: both open.
    expect(isOpen(utc(2026, 12, 10, 8), 'tokyo')).toBe(true);
    expect(sessionAt(utc(2026, 12, 10, 8))).toBe('london');
  });

  it('reports off-hours at the weekend, when every market is shut', () => {
    // Saturday.
    expect(sessionAt(utc(2026, 12, 12, 12))).toBe('offHours');
  });

  it('does not read midnight as hour 24 and fall out of Tokyo', () => {
    // 00:00 UTC is 09:00 in Tokyo — the first minute of its session.
    expect(sessionAt(utc(2026, 12, 10, 0))).toBe('tokyo');
  });

  it('answers off-hours for a time it cannot read rather than throwing', () => {
    expect(sessionAt(Number.NaN)).toBe('offHours');
    expect(sessionAt(Number.POSITIVE_INFINITY)).toBe('offHours');
  });
});

describe('summariseSessions', () => {
  const t = (h: number, pips: number | null) => ({ bar_time: utc(2026, 12, 10, h), result_pips: pips });

  it('keeps every session in a fixed order, including the empty ones', () => {
    const out = summariseSessions([t(2, 10)]);
    expect(out.map((s) => s.id)).toEqual(SESSIONS.map((s) => s.id));
    expect(out.find((s) => s.id === 'sydney')).toMatchObject({ fired: 0, closed: 0, pips: 0, average: null });
  });

  it('totals pips and counts the record per session', () => {
    const out = summariseSessions([t(2, 10), t(3, -4), t(4, 20), t(14, -8)]);
    const tokyo = out.find((s) => s.id === 'tokyo')!;
    expect(tokyo).toMatchObject({ fired: 3, closed: 3, wins: 2, losses: 1, pips: 26 });
    expect(tokyo.average).toBeCloseTo(26 / 3, 6);
    expect(out.find((s) => s.id === 'overlap')).toMatchObject({ fired: 1, pips: -8 });
  });

  it('counts an unresolved trade as fired but not as closed', () => {
    const out = summariseSessions([t(2, null), t(2, 10)]);
    const tokyo = out.find((s) => s.id === 'tokyo')!;
    expect(tokyo).toMatchObject({ fired: 2, closed: 1, pips: 10 });
    expect(tokyo.average).toBeCloseTo(10, 6);
  });

  it('counts a close within a pip and a half as a scratch, not a win', () => {
    const out = summariseSessions([t(2, 1), t(2, -1), t(2, 2)]);
    expect(out.find((s) => s.id === 'tokyo')).toMatchObject({ wins: 1, losses: 0, scratches: 2 });
  });

  it('leaves the average null rather than dividing by zero', () => {
    for (const s of summariseSessions([])) {
      expect(s.average).toBeNull();
      expect(s.pips).toBe(0);
    }
  });

  it('ignores a pip figure that is not a number', () => {
    const out = summariseSessions([{ bar_time: utc(2026, 12, 10, 2), result_pips: Number.NaN }]);
    expect(out.find((s) => s.id === 'tokyo')).toMatchObject({ fired: 1, closed: 0, pips: 0 });
  });
});

describe('the weekend', () => {
  it('is off-hours even at an hour that would be a session on a weekday', () => {
    // Saturday noon: 12:00 is inside London's 08:00-17:00, but the market is shut.
    expect(sessionAt(utc(2026, 12, 12, 12))).toBe('offHours');
    expect(sessionAt(utc(2026, 12, 13, 12))).toBe('offHours');
    // The same hour on the Friday is a real session.
    expect(sessionAt(utc(2026, 12, 11, 12))).toBe('london');
  });

  it('opens the week in Sydney on Sunday evening UTC, which is Monday there', () => {
    // 2026-12-13 is a Sunday. 21:00 UTC is 08:00 Monday in Sydney (UTC+11).
    expect(sessionAt(utc(2026, 12, 13, 21))).toBe('sydney');
    expect(sessionAt(utc(2026, 12, 13, 19))).toBe('offHours');
  });
});
