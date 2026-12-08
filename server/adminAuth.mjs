/**
 * Who may drive /api/admin, and how fast they may guess.
 *
 * The token itself was already compared in constant time. What was missing
 * was any limit on ATTEMPTS: nothing stopped a stranger trying bearer tokens
 * as fast as the platform would serve them, so the whole gate rested on the
 * entropy of one string and nothing noticed it being attacked.
 *
 * THE CORRECT TOKEN IS CHECKED FIRST, AND IS NEVER LOCKED OUT
 * ───────────────────────────────────────────────────────────
 * This is the design decision that matters. A lockout keyed on "requests to
 * this endpoint" would let anybody lock the owner out of their own admin by
 * spamming it — turning a rate limit into a denial of service against the
 * one person it exists to protect.
 *
 * So the token is compared BEFORE the lockout is consulted. A correct token
 * always works and clears the counter; only a WRONG one is counted. An
 * attacker gains nothing from this ordering, because their guesses are wrong
 * by definition — once the counter trips, no further guess is even compared
 * until the window passes, which is exactly the rate limit.
 *
 * IT FAILS OPEN ON THE COUNTER AND CLOSED ON THE TOKEN
 * ────────────────────────────────────────────────────
 * The counter lives in Postgres, because a serverless instance is ephemeral
 * and two requests can land on two machines — an in-memory count would reset
 * constantly and limit nothing. But the database can be down, and when it is
 * the right answer is still to honour a correct token: losing the ability to
 * settle a trade because the counter could not be written would be a worse
 * failure than the one being prevented. A wrong token is refused either way.
 */
import { getSetting, putSetting } from './db.mjs';

/** Wrong guesses allowed before the endpoint stops comparing at all. */
export const MAX_FAILURES = 10;

/** How long it stays shut once tripped, and the window failures age out over. */
export const LOCKOUT_MS = 15 * 60 * 1000;

/**
 * The shortest ADMIN_TOKEN this endpoint will operate with.
 *
 * A rate limit buys time; it does not save a guessable secret. Ten guesses
 * per quarter hour is ~1,000 a day, which is nothing against 128 bits and
 * plenty against a password somebody invented. Refusing to run on a short
 * one is what makes the limit meaningful rather than decorative.
 */
export const MIN_TOKEN_CHARS = 24;

export const LOCKOUT_KEY = 'adminLockout';

/**
 * Per-instance memory of when the lockout ends.
 *
 * Purely an optimisation: a warm instance that already knows it is locked
 * answers without touching the database, so spamming a locked endpoint costs
 * nothing. It is never the source of truth — a cold instance reads Postgres,
 * which is why the state lives there.
 */
let lockedUntil = 0;

/** Tests only: forget what this instance remembers. */
export function resetLockoutCache() {
  lockedUntil = 0;
}

const refused = { ok: false, status: 401, body: { error: 'UNAUTHORIZED', errorMessage: 'Not authorised.' } };

/**
 * Decide whether this request may proceed.
 *
 * Returns `{ ok: true }` or `{ ok: false, status, body }`. Every refusal
 * carries the SAME message whatever the reason — a caller with the wrong
 * token must not be able to learn whether the endpoint is configured, how
 * long the real token is, or whether it is currently locked. The reasons go
 * to the server log, where they are useful and not to an attacker.
 */
export async function authoriseAdmin(headers, offered, env = process.env, deps = {}) {
  const now = deps.now ?? Date.now();
  const read = deps.getSetting ?? getSetting;
  const write = deps.putSetting ?? putSetting;

  const expected = env.ADMIN_TOKEN?.trim();
  if (!expected) {
    console.warn('/api/admin refused: ADMIN_TOKEN is not set');
    return refused;
  }
  if (expected.length < MIN_TOKEN_CHARS) {
    // A deployment mistake, not an attack. Loud in the log, silent to the
    // caller: telling them the token is short is telling them it is worth
    // guessing.
    console.error(
      `/api/admin refused: ADMIN_TOKEN is ${expected.length} characters, the minimum is ${MIN_TOKEN_CHARS}. ` +
        'Rotate it (openssl rand -hex 24) and redeploy.',
    );
    return refused;
  }

  // Compared BEFORE the lockout is consulted — see the header.
  if (offered && offered.length === expected.length && timingSafeEqual(offered, expected)) {
    if (lockedUntil !== 0) lockedUntil = 0;
    try {
      const state = await read(LOCKOUT_KEY, env);
      if (state && Number(state.failures) > 0) await write(LOCKOUT_KEY, { failures: 0, until: 0 }, env);
    } catch {
      /* clearing the counter is housekeeping; never fail a valid request on it */
    }
    return { ok: true };
  }

  // Wrong token from here on.
  if (now < lockedUntil) return refused;

  let state = null;
  try {
    state = await read(LOCKOUT_KEY, env);
  } catch {
    // Fails open on the counter: no database, no rate limit, but a wrong
    // token is still a wrong token.
    console.warn('/api/admin refused (lockout state unreadable)');
    return refused;
  }

  const until = Number(state?.until) || 0;
  if (now < until) {
    lockedUntil = until;
    console.warn('/api/admin refused: locked out until ' + new Date(until).toISOString());
    return refused;
  }

  // The window has passed, so an old count no longer applies.
  const failures = (until > 0 ? 0 : Number(state?.failures) || 0) + 1;
  const next = failures >= MAX_FAILURES ? { failures, until: now + LOCKOUT_MS } : { failures, until: 0 };
  try {
    await write(LOCKOUT_KEY, next, env);
  } catch {
    /* unrecorded attempt; still refused */
  }
  if (next.until > 0) {
    lockedUntil = next.until;
    console.error(`/api/admin: ${failures} failed attempts, locked for ${LOCKOUT_MS / 60000} minutes`);
  } else {
    console.warn(`/api/admin refused (failed attempt ${failures} of ${MAX_FAILURES})`);
  }
  return refused;
}

/** Constant-time over equal-length strings. Length is checked by the caller. */
function timingSafeEqual(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
