/**
 * The admin gate: the token, its length, and how fast it may be guessed.
 *
 * The property worth the most attention is that a CORRECT token is never
 * locked out. A limiter keyed on requests rather than on failures would let
 * any stranger shut the owner out of their own admin by spamming it, which
 * turns a rate limit into a denial of service against the person it is for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCKOUT_KEY,
  LOCKOUT_MS,
  MAX_FAILURES,
  MIN_TOKEN_CHARS,
  authoriseAdmin,
  resetLockoutCache,
} from './adminAuth.mjs';

const GOOD = 'a'.repeat(40);
const env = { ADMIN_TOKEN: GOOD };
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

/** A settings table in memory. */
function store(initial = null) {
  let value = initial;
  return {
    getSetting: vi.fn(async () => value),
    putSetting: vi.fn(async (_k, v) => {
      value = v;
    }),
    read: () => value,
  };
}

beforeEach(() => {
  resetLockoutCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the token', () => {
  it('lets the right one through', async () => {
    const s = store();
    expect((await authoriseAdmin({}, GOOD, env, { ...s, now: NOW })).ok).toBe(true);
  });

  it('refuses the wrong one', async () => {
    const s = store();
    const out = await authoriseAdmin({}, 'b'.repeat(40), env, { ...s, now: NOW });
    expect(out.ok).toBe(false);
    expect(out.status).toBe(401);
  });

  it('refuses when none is offered', async () => {
    const s = store();
    expect((await authoriseAdmin({}, '', env, { ...s, now: NOW })).ok).toBe(false);
  });

  it('refuses everything when ADMIN_TOKEN is unset', async () => {
    const s = store();
    expect((await authoriseAdmin({}, GOOD, {}, { ...s, now: NOW })).ok).toBe(false);
  });

  /** A prefix of the real token must not pass. */
  it('refuses a token of the wrong length', async () => {
    const s = store();
    expect((await authoriseAdmin({}, 'a'.repeat(39), env, { ...s, now: NOW })).ok).toBe(false);
  });
});

describe('the minimum length', () => {
  it('refuses to run on a token shorter than the minimum', async () => {
    const short = 'a'.repeat(MIN_TOKEN_CHARS - 1);
    const s = store();
    // Even the CORRECT token does not work: the deployment is misconfigured.
    const out = await authoriseAdmin({}, short, { ADMIN_TOKEN: short }, { ...s, now: NOW });
    expect(out.ok).toBe(false);
  });

  it('accepts one exactly at the minimum', async () => {
    const ok = 'a'.repeat(MIN_TOKEN_CHARS);
    const s = store();
    expect((await authoriseAdmin({}, ok, { ADMIN_TOKEN: ok }, { ...s, now: NOW })).ok).toBe(true);
  });

  /** The log must name the problem; the caller must not learn it. */
  it('says why in the log and not in the response', async () => {
    const short = 'a'.repeat(8);
    const s = store();
    const out = await authoriseAdmin({}, 'wrong', { ADMIN_TOKEN: short }, { ...s, now: NOW });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('minimum'));
    expect(JSON.stringify(out.body)).not.toMatch(/length|short|minimum|8/i);
  });
});

describe('the rate limit', () => {
  const wrong = (n = 0) => `b${n}`.padEnd(40, 'b');

  it('counts a failed attempt', async () => {
    const s = store();
    await authoriseAdmin({}, wrong(), env, { ...s, now: NOW });
    expect(s.read()).toEqual({ failures: 1, until: 0 });
  });

  it('locks out after the limit and stops comparing', async () => {
    const s = store();
    for (let i = 0; i < MAX_FAILURES; i++) {
      await authoriseAdmin({}, wrong(i), env, { ...s, now: NOW });
    }
    expect(s.read().failures).toBe(MAX_FAILURES);
    expect(s.read().until).toBe(NOW + LOCKOUT_MS);
  });

  /**
   * THE PROPERTY THIS FILE EXISTS FOR.
   *
   * If the lockout were consulted before the token, anybody could spam the
   * endpoint and shut the owner out of their own admin.
   */
  it('still lets the correct token through while locked out', async () => {
    resetLockoutCache();
    const s = store({ failures: MAX_FAILURES, until: NOW + LOCKOUT_MS });
    const out = await authoriseAdmin({}, GOOD, env, { ...s, now: NOW + 1000 });
    expect(out.ok).toBe(true);
  });

  /**
   * The same property against a WARM instance — the one that caught nothing
   * until it was added. After this instance has locked itself out, a correct
   * token must still get through, or the owner is shut out of their own
   * admin by somebody else's guessing.
   */
  it('still lets the correct token through on an instance that just locked itself', async () => {
    const s = store();
    for (let i = 0; i < MAX_FAILURES; i++) await authoriseAdmin({}, wrong(i), env, { ...s, now: NOW });
    expect(s.read().until).toBe(NOW + LOCKOUT_MS); // this instance is locked
    const out = await authoriseAdmin({}, GOOD, env, { ...s, now: NOW + 1000 });
    expect(out.ok).toBe(true);
  });

  /** And the lockout must be lifted by it, not merely bypassed once. */
  it('clears the lockout entirely when the correct token arrives', async () => {
    const s = store();
    for (let i = 0; i < MAX_FAILURES; i++) await authoriseAdmin({}, wrong(i), env, { ...s, now: NOW });
    await authoriseAdmin({}, GOOD, env, { ...s, now: NOW + 1000 });
    expect(s.read()).toEqual({ failures: 0, until: 0 });
    // and a later wrong attempt starts from one again, not from the ceiling
    await authoriseAdmin({}, wrong(99), env, { ...s, now: NOW + 2000 });
    expect(s.read().failures).toBe(1);
  });

  it('clears the counter when the correct token is used', async () => {
    const s = store({ failures: 4, until: 0 });
    await authoriseAdmin({}, GOOD, env, { ...s, now: NOW });
    expect(s.read()).toEqual({ failures: 0, until: 0 });
  });

  it('does not write on a valid request when there is nothing to clear', async () => {
    const s = store({ failures: 0, until: 0 });
    await authoriseAdmin({}, GOOD, env, { ...s, now: NOW });
    expect(s.putSetting).not.toHaveBeenCalled();
  });

  it('refuses a wrong token during the lockout without recording more', async () => {
    const s = store({ failures: MAX_FAILURES, until: NOW + LOCKOUT_MS });
    const out = await authoriseAdmin({}, wrong(), env, { ...s, now: NOW + 1000 });
    expect(out.ok).toBe(false);
    expect(s.putSetting).not.toHaveBeenCalled();
  });

  it('starts counting again once the window has passed', async () => {
    const s = store({ failures: MAX_FAILURES, until: NOW });
    await authoriseAdmin({}, wrong(), env, { ...s, now: NOW + LOCKOUT_MS + 1 });
    expect(s.read()).toEqual({ failures: 1, until: 0 });
  });

  /** A warm instance should not hit the database to say "still locked". */
  it('remembers the lockout in the instance and skips the read', async () => {
    const s = store();
    for (let i = 0; i < MAX_FAILURES; i++) await authoriseAdmin({}, wrong(i), env, { ...s, now: NOW });
    s.getSetting.mockClear();
    const out = await authoriseAdmin({}, wrong(99), env, { ...s, now: NOW + 1000 });
    expect(out.ok).toBe(false);
    expect(s.getSetting).not.toHaveBeenCalled();
  });
});

describe('when the database is unavailable', () => {
  const broken = {
    getSetting: async () => {
      throw new Error('no connection');
    },
    putSetting: async () => {
      throw new Error('no connection');
    },
  };

  /** Losing the admin because a counter could not be written is worse. */
  it('still honours a correct token', async () => {
    expect((await authoriseAdmin({}, GOOD, env, { ...broken, now: NOW })).ok).toBe(true);
  });

  it('still refuses a wrong one', async () => {
    expect((await authoriseAdmin({}, 'b'.repeat(40), env, { ...broken, now: NOW })).ok).toBe(false);
  });
});

describe('what a refusal reveals', () => {
  /** Every reason must look identical from outside. */
  it('answers identically whatever the reason', async () => {
    const s = store();
    const bodies = [
      await authoriseAdmin({}, 'b'.repeat(40), env, { ...s, now: NOW }),
      await authoriseAdmin({}, '', env, { ...s, now: NOW }),
      await authoriseAdmin({}, GOOD, {}, { ...s, now: NOW }),
      await authoriseAdmin({}, 'x', { ADMIN_TOKEN: 'short' }, { ...s, now: NOW }),
      await authoriseAdmin({}, 'b'.repeat(40), env, {
        ...store({ failures: MAX_FAILURES, until: NOW + LOCKOUT_MS }),
        now: NOW,
      }),
    ].map((r) => JSON.stringify({ status: r.status, body: r.body }));
    expect(new Set(bodies).size).toBe(1);
  });

  /** A 429 would confirm to an attacker that they are being counted. */
  it('uses 401 for the lockout too, not 429', async () => {
    resetLockoutCache();
    const s = store({ failures: MAX_FAILURES, until: NOW + LOCKOUT_MS });
    expect((await authoriseAdmin({}, 'b'.repeat(40), env, { ...s, now: NOW })).status).toBe(401);
  });
});

describe('the settings key', () => {
  it('is not one the entry switches use', () => {
    expect(LOCKOUT_KEY).not.toBe('entries');
  });
});
