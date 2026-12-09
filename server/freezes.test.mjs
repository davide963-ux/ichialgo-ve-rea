/**
 * Freeze windows: times the operator has told the scanner not to trade.
 *
 * The property this file exists for is that a window EXPIRES. A freeze
 * stored as a bare time would silence the scanner at that hour every day
 * for ever, and the failure is invisible — no trades in the afternoon and
 * nothing saying why. Every test about dates below is about that.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_FREEZES,
  frozenAt,
  readFreezes,
  validateFreeze,
  validateFreezes,
  windowInstant,
} from './settings.mjs';

const NFP = { day: '2026-12-10', from: '14:25', to: '15:35', note: 'NFP' };
const MORNING = Date.UTC(2026, 11, 10, 6, 0, 0);
const at = (h, m = 0) => Math.floor(Date.UTC(2026, 11, 10, h, m) / 1000);

describe('windowInstant', () => {
  it('reads a date and time as UTC', () => {
    expect(windowInstant('2026-12-10', '14:25')).toBe(Math.floor(Date.UTC(2026, 11, 10, 14, 25) / 1000));
  });

  /** Date.UTC rolls 2026-13-45 into next year rather than refusing it. */
  it('refuses a date that is not real', () => {
    expect(windowInstant('2026-13-45', '14:25')).toBe(null);
    expect(windowInstant('2026-02-30', '14:25')).toBe(null);
  });

  it('refuses a time that is not real', () => {
    for (const t of ['25:00', '14:60', '2:5', '1425', '', 'noon']) {
      expect(windowInstant('2026-12-10', t), t).toBe(null);
    }
  });
});

describe('one window', () => {
  it('accepts what the page sends', () => {
    const out = validateFreeze(NFP);
    expect(out.ok).toBe(true);
    expect(out.window).toMatchObject({ day: '2026-12-10', from: '14:25', to: '15:35', note: 'NFP' });
  });

  /** Swapping the ends silently would freeze a span nobody asked for. */
  it('refuses a window that ends before it starts', () => {
    expect(validateFreeze({ ...NFP, from: '15:35', to: '14:25' }).ok).toBe(false);
  });

  it('refuses a window of no length', () => {
    expect(validateFreeze({ ...NFP, from: '14:25', to: '14:25' }).ok).toBe(false);
  });

  /** A freeze is a pause, not a holiday. */
  it('refuses a window longer than twelve hours', () => {
    expect(validateFreeze({ day: '2026-12-10', from: '01:00', to: '23:00' }).ok).toBe(false);
  });

  /** 22:00 to 02:00 on one date is a typo, not an overnight freeze. */
  it('needs an explicit end date to cross midnight', () => {
    expect(validateFreeze({ day: '2026-12-10', from: '22:00', to: '02:00' }).ok).toBe(false);
    const over = validateFreeze({ day: '2026-12-10', from: '22:00', to: '02:00', endDay: '2026-12-11' });
    expect(over.ok).toBe(true);
    expect(over.window.end - over.window.start).toBe(4 * 3600);
  });

  it('refuses rubbish', () => {
    for (const bad of [null, undefined, 'x', 42, [], {}]) expect(validateFreeze(bad).ok, String(bad)).toBe(false);
  });

  it('caps the note', () => {
    expect(validateFreeze({ ...NFP, note: 'x'.repeat(500) }).window.note).toHaveLength(80);
  });
});

describe('the list', () => {
  it('drops windows that have already ended', () => {
    const past = { day: '2026-12-09', from: '14:25', to: '15:35' };
    const out = validateFreezes([past, NFP], MORNING);
    expect(out.ok).toBe(true);
    expect(out.windows).toHaveLength(1);
    expect(out.windows[0].day).toBe('2026-12-10');
  });

  it('keeps a window that is running right now', () => {
    const out = validateFreezes([NFP], Date.UTC(2026, 11, 10, 14, 30));
    expect(out.windows).toHaveLength(1);
  });

  it('sorts by start', () => {
    const later = { day: '2026-12-10', from: '18:00', to: '18:30' };
    const out = validateFreezes([later, NFP], MORNING);
    expect(out.windows.map((w) => w.from)).toEqual(['14:25', '18:00']);
  });

  it('refuses the whole list when one window is bad', () => {
    expect(validateFreezes([NFP, { day: 'nope', from: '1', to: '2' }], MORNING).ok).toBe(false);
  });

  it('caps how many can be stored', () => {
    const many = Array.from({ length: MAX_FREEZES + 1 }, () => NFP);
    expect(validateFreezes(many, MORNING).ok).toBe(false);
  });

  it('refuses anything that is not a list', () => {
    for (const bad of [null, {}, 'x', 7]) expect(validateFreezes(bad, MORNING).ok, String(bad)).toBe(false);
  });

  /** A row written by an older build must not break the scanner. */
  it('reads past rubbish rather than throwing', () => {
    expect(readFreezes([NFP, null, 'x', { day: 'bad' }])).toHaveLength(1);
    expect(readFreezes(null)).toEqual([]);
    expect(readFreezes('nope')).toEqual([]);
  });
});

describe('frozenAt', () => {
  const windows = readFreezes([NFP]);

  it('is open before and after', () => {
    expect(frozenAt(windows, at(14, 0))).toBe(null);
    expect(frozenAt(windows, at(16, 0))).toBe(null);
  });

  it('is frozen from the start to just before the end', () => {
    expect(frozenAt(windows, at(14, 25))).not.toBe(null);
    expect(frozenAt(windows, at(15, 34))).not.toBe(null);
  });

  /** Half-open, so two windows that meet do not both claim the instant. */
  it('is open again exactly at the end', () => {
    expect(frozenAt(windows, at(15, 35))).toBe(null);
  });

  /**
   * THE WHOLE POINT. The same clock time on another day is not frozen.
   */
  it('does not freeze the same hour on another day', () => {
    const tomorrow = Math.floor(Date.UTC(2026, 11, 11, 14, 30) / 1000);
    expect(frozenAt(windows, tomorrow)).toBe(null);
  });

  it('says which window caught it, so the run log can name it', () => {
    expect(frozenAt(windows, at(14, 30)).note).toBe('NFP');
  });

  it('copes with no windows at all', () => {
    expect(frozenAt([], at(14, 30))).toBe(null);
    expect(frozenAt(null, at(14, 30))).toBe(null);
  });
});
