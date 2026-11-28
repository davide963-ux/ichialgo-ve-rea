/**
 * The staleness verdict.
 *
 * This is the one piece of the app whose job is to say that the app is not
 * working, so a bug here is silent by construction: it would restore exactly
 * the failure mode the indicator was added to remove — a dead scanner that
 * looks like a quiet market. Every branch is pinned, including the two that
 * must NOT warn.
 */
import { describe, expect, it } from 'vitest';
import { SCAN_THRESHOLDS, isForexOpen, scanHealth, type LastScan } from './scanHealth';

/** Wednesday 2026-12-02 12:00:00 UTC — mid-week, market open. */
const OPEN = Date.UTC(2026, 11, 2, 12, 0, 0);
/** Saturday 2026-12-05 12:00:00 UTC — market shut. */
const SHUT = Date.UTC(2026, 11, 5, 12, 0, 0);

const run = (over: Partial<LastScan> = {}): LastScan => ({
  startedAt: Math.floor(OPEN / 1000) - 60,
  finishedAt: Math.floor(OPEN / 1000) - 58,
  ok: true,
  scanned: 7,
  recorded: 0,
  resolved: 0,
  source: 'token',
  errorCount: 0,
  ...over,
});

/** A run that started `seconds` before `nowMs` and finished cleanly. */
const ranAgo = (seconds: number, nowMs = OPEN, over: Partial<LastScan> = {}): LastScan =>
  run({ startedAt: Math.floor(nowMs / 1000) - seconds, finishedAt: Math.floor(nowMs / 1000) - seconds + 2, ...over });

describe('isForexOpen', () => {
  it('is shut all day Saturday', () => {
    expect(isForexOpen(Date.UTC(2026, 11, 5, 3, 0))).toBe(false);
    expect(isForexOpen(Date.UTC(2026, 11, 5, 23, 59))).toBe(false);
  });

  it('opens Sunday at 22:00 UTC, not before', () => {
    expect(isForexOpen(Date.UTC(2026, 11, 6, 21, 59))).toBe(false);
    expect(isForexOpen(Date.UTC(2026, 11, 6, 22, 0))).toBe(true);
  });

  it('closes Friday at 22:00 UTC', () => {
    expect(isForexOpen(Date.UTC(2026, 11, 4, 21, 59))).toBe(true);
    expect(isForexOpen(Date.UTC(2026, 11, 4, 22, 0))).toBe(false);
  });

  it('is open right through midweek nights', () => {
    expect(isForexOpen(Date.UTC(2026, 11, 2, 3, 0))).toBe(true);
  });
});

describe('scanHealth', () => {
  it('treats a missing field as unknown, not as a failure', () => {
    // An older deployment serves no `lastScan`. Guessing "never run" from a
    // missing field would put a red warning on a healthy deploy.
    const h = scanHealth(undefined, OPEN);
    expect(h.verdict).toBe('unknown');
    expect(h.warn).toBe(false);
  });

  it('separates "field absent" from "table empty"', () => {
    expect(scanHealth(null, OPEN).verdict).toBe('never');
    expect(scanHealth(null, OPEN).warn).toBe(true);
  });

  it('does not warn that the scanner never ran while the market is shut', () => {
    const h = scanHealth(null, SHUT);
    expect(h.verdict).toBe('closed');
    expect(h.warn).toBe(false);
  });

  it('is fresh just inside the late threshold', () => {
    const h = scanHealth(ranAgo(SCAN_THRESHOLDS.lateSeconds - 1), OPEN);
    expect(h.verdict).toBe('fresh');
    expect(h.warn).toBe(false);
  });

  it('is late just past it, and stale past the longer one', () => {
    expect(scanHealth(ranAgo(SCAN_THRESHOLDS.lateSeconds + 1), OPEN).verdict).toBe('late');
    expect(scanHealth(ranAgo(SCAN_THRESHOLDS.staleSeconds - 1), OPEN).verdict).toBe('late');
    expect(scanHealth(ranAgo(SCAN_THRESHOLDS.staleSeconds + 1), OPEN).verdict).toBe('stale');
  });

  it('reports the GitHub-Actions-only cadence as a problem', () => {
    // The measured average from the workflow's own comment: 7.4 hours. With
    // that as the only trigger this must read stale, because it is.
    const h = scanHealth(ranAgo(Math.round(7.4 * 3600)), OPEN);
    expect(h.verdict).toBe('stale');
    expect(h.warn).toBe(true);
  });

  it('never warns about a gap while the market is shut', () => {
    const h = scanHealth(ranAgo(50 * 3600, SHUT), SHUT);
    expect(h.verdict).toBe('closed');
    expect(h.warn).toBe(false);
    expect(h.message).toContain('Market closed');
  });

  it('ranks a failed scan above a stale one', () => {
    // The trigger IS firing; the scan is broken. Reporting the gap would
    // send you to look at the cron, which is the part that works.
    const h = scanHealth(ranAgo(10 * 3600, OPEN, { ok: false, errorCount: 7 }), OPEN);
    expect(h.verdict).toBe('failing');
    expect(h.message).toContain('7 errors');
  });

  it('still reports a failed scan at the weekend', () => {
    // A scan that broke on Friday is still broken on Saturday: the market
    // closing does not repair it.
    expect(scanHealth(ranAgo(3600, SHUT, { ok: false }), SHUT).verdict).toBe('failing');
  });

  it('calls a run that never finished a failure, not a fresh one', () => {
    const h = scanHealth(
      ranAgo(SCAN_THRESHOLDS.unfinishedSeconds + 60, OPEN, { finishedAt: null, ok: null }),
      OPEN,
    );
    expect(h.verdict).toBe('failing');
    expect(h.message).toContain('never finished');
  });

  it('leaves a scan that is merely still running alone', () => {
    // Started seconds ago and not finished yet is the normal state of every
    // scan while it runs. Flagging it would make the indicator flicker red
    // on every successful firing.
    const h = scanHealth(ranAgo(20, OPEN, { finishedAt: null, ok: null }), OPEN);
    expect(h.verdict).toBe('fresh');
    expect(h.warn).toBe(false);
  });

  it('words every message as grammatical English', () => {
    // "No scan for 7 h ago" shipped once. Most of these messages read as a
    // point in time and want "ago"; the stale one reads as a length and must
    // not have it, so the suffix belongs to the message, not to the helper.
    expect(scanHealth(ranAgo(5 * 3600), OPEN).message).toBe('No scan for 5 h. The trigger has stopped.');
    expect(scanHealth(ranAgo(70 * 60), OPEN).message).toBe('Last scan 1 h ago — overdue.');
    expect(scanHealth(ranAgo(120), OPEN).message).toBe('Last scan 2 min ago.');
    expect(scanHealth(ranAgo(30), OPEN).message).toBe('Last scan 30s ago.');
    expect(scanHealth(ranAgo(600, OPEN, { ok: false, errorCount: 1 }), OPEN).message).toBe(
      'The last scan ran 10 min ago and failed (1 error).',
    );
    expect(scanHealth(ranAgo(600, SHUT, { ok: true }), SHUT).message).toBe('Market closed. Last scan 10 min ago.');
  });

  it('never reports a negative age from a clock skewed forward', () => {
    // The timestamp is the server's and `now` is the browser's. A reader
    // whose clock is behind must not see "-3 min ago".
    const h = scanHealth(run({ startedAt: Math.floor(OPEN / 1000) + 300 }), OPEN);
    expect(h.ageSeconds).toBe(0);
    expect(h.verdict).toBe('fresh');
  });
});
