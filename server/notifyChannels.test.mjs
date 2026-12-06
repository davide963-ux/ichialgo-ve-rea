/**
 * Both notifiers must handle every event the scanner emits.
 *
 * The scanner keeps ONE list of the things the database accepted, and Telegram
 * and Web Push each format it for themselves. The whole reason for that shape
 * is to make it impossible to wire a new kind of event to one channel and
 * forget the other — but "impossible" is only true if something checks, so
 * this reads the kinds straight out of the scanner's source and asserts both
 * formatters know each one.
 *
 * Asserting against source is unusual and deliberate: the alternative is a
 * hand-written list of kinds, which is a third place to forget to update. The
 * project already does this in src/config/seo.test.ts for the same reason.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { telegramTextOf } from './notify.mjs';
import { formatPush } from './push.mjs';

const source = readFileSync(new URL('./scanner.mjs', import.meta.url), 'utf8');

/** Every `events.push({ kind: 'x', ... })` the scanner contains. */
const KINDS = [...source.matchAll(/events\.push\(\{\s*kind:\s*'([a-zA-Z]+)'/g)].map((m) => m[1]);

/** A plausible payload for each kind, enough for both formatters to run. */
const SAMPLE = {
  signal: {
    kind: 'signal',
    row: {
      id: 's1',
      symbol: 'EUR/USD',
      direction: 'LONG',
      entry: 1.08432,
      stop_loss: 1.08192,
      targets: [1.08672, 1.08912, 1.09152],
      timeframe: '30M',
      entry_type: 'breakout',
      bar_time: 1_700_000_000,
    },
  },
  breakEven: {
    kind: 'breakEven',
    trade: { id: 't1', symbol: 'EUR/USD', direction: 'LONG', entry: 1.084, break_even_stop: 1.0841 },
  },
  target: {
    kind: 'target',
    trade: { id: 't1', symbol: 'EUR/USD', direction: 'LONG', banked_pips: 22 },
    targetsHit: 2,
    total: 3,
  },
  resolution: {
    kind: 'resolution',
    trade: { id: 't1', symbol: 'EUR/USD', direction: 'LONG', result_pips: 44, bar_time: 1_700_000_000 },
    outcome: { result: 'tp2', resultPips: 44 },
  },
};

describe('the scanner feeds both notifiers', () => {
  it('emits at least the four kinds this system has', () => {
    expect(KINDS.length).toBeGreaterThanOrEqual(4);
    expect(new Set(KINDS).size).toBe(KINDS.length);
  });

  /**
   * If this fails, somebody added an event kind to the scanner and did not add
   * it here - which means it is also missing from at least one of the two
   * formatters below.
   */
  it('has a sample for every kind the scanner emits', () => {
    for (const kind of KINDS) {
      expect(SAMPLE[kind], `no sample for '${kind}' - was a new event added?`).toBeDefined();
    }
  });

  it('formats every kind for Telegram', () => {
    for (const kind of KINDS) {
      const text = telegramTextOf(SAMPLE[kind]);
      expect(text, `Telegram cannot format '${kind}'`).toBeTruthy();
      expect(typeof text).toBe('string');
    }
  });

  it('formats every kind for Web Push', () => {
    for (const kind of KINDS) {
      const out = formatPush(SAMPLE[kind]);
      expect(out, `Web Push cannot format '${kind}'`).toBeTruthy();
      expect(out.title, `'${kind}' has no title`).toBeTruthy();
      expect(out.body, `'${kind}' has no body`).toBeTruthy();
      expect(out.tag, `'${kind}' has no tag, so a re-send would duplicate`).toBeTruthy();
      expect(out.url, `'${kind}' has nowhere to tap through to`).toMatch(/^\//);
    }
  });

  /**
   * A notification body over the 4KB encrypted-payload limit fails with a 413,
   * which classifies as our fault and is therefore never pruned - it would
   * simply fail on every scan for ever. Nothing here is close, and this keeps
   * it that way.
   */
  it('keeps every push payload far inside the 4KB limit', () => {
    for (const kind of KINDS) {
      const bytes = new TextEncoder().encode(JSON.stringify(formatPush(SAMPLE[kind]))).length;
      expect(bytes, `'${kind}' payload`).toBeLessThan(1024);
    }
  });

  /** The scanner must not reach a formatter directly any more. */
  it('does not import the per-kind Telegram formatters into the scanner', () => {
    expect(source).not.toMatch(/import \{[^}]*formatSignal/);
    expect(source).toContain('telegramTextOf');
    expect(source).toContain('pushAll');
  });
});
