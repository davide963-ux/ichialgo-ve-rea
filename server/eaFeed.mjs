/**
 * The payload an MT5 Expert Advisor mirrors, and who may read it.
 *
 * WHY THIS IS NOT /api/signals?open=1
 * ───────────────────────────────────
 * That endpoint serves the website, and the website is free to change: a
 * field renamed there is one deploy. An EA is installed on other people's
 * terminals and updated whenever they get round to it, so the shape it
 * reads has to be something this project promises not to break. Hence `v`,
 * a deliberately small set of fields, and a module whose whole job is to
 * decide that shape.
 *
 * A ROW THAT CANNOT BE TRADED IS LEFT OUT, NEVER NULLED
 * ────────────────────────────────────────────────────
 * MQL5 has no null. Whatever a JSON parser written in it does with one, the
 * value that reaches an OrderSend is a number, and 0.0 is a perfectly valid
 * price to send: a stop-loss at 0.00000 is a position with no stop. So a
 * row missing an entry, a stop or a target is dropped here rather than
 * emitted with holes for the EA to fall into.
 */
import { bearerOf, secretsMatch } from './scanAuth.mjs';

/** The shape version. Bump only when a field CHANGES or disappears. */
export const EA_VERSION = 1;

/**
 * A real number, or null.
 *
 * null and '' are rejected EXPLICITLY, because Number(null) is 0 and
 * Number('') is 0 and both are finite. Letting those through is precisely
 * the failure this module exists to prevent: a missing break-even stop
 * would arrive at the terminal as 0.00000 and be a perfectly valid price
 * to move a stop to. The first draft of this helper had that bug and the
 * tests caught it.
 */
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * One open trade, as an EA needs it.
 *
 * Returns null for anything untradeable, which the caller filters out.
 */
export function eaSignal(row) {
  const entry = num(row?.entry);
  const sl = num(row?.stop_loss);
  const side = String(row?.direction ?? '').toUpperCase() === 'LONG' ? 'BUY' : 'SELL';
  if (entry === null || sl === null || entry <= 0 || sl <= 0) return null;
  if (!row?.symbol || !row?.id) return null;
  if (String(row.direction ?? '').toUpperCase() !== 'LONG' && String(row.direction ?? '').toUpperCase() !== 'SHORT') {
    return null;
  }

  /**
   * The targets, falling back to the single take_profit for rows written
   * before scaling out existed. All must be real prices: a partial list
   * would have the EA close a third at a level it invented.
   */
  const list = Array.isArray(row.targets) && row.targets.length > 0 ? row.targets : [row.take_profit];
  const tp = list.map(num);
  if (tp.length === 0 || tp.some((v) => v === null || v <= 0)) return null;

  const hit = Math.max(0, Math.trunc(num(row.targets_hit) ?? 0));
  const beStop = num(row.break_even_stop);
  /**
   * `be` means "the site has recorded the move", not "the stop should be
   * there". The EA mirrors rather than re-deriving, so it must not move a
   * stop on its own arithmetic — and a recorded move with no price to move
   * to is not actionable, so it reports false rather than true-with-no-stop.
   */
  const be = num(row.break_even_at) !== null && beStop !== null;

  return {
    id: String(row.id),
    /**
     * Six letters, no slash. The broker's own suffix (.a, m, -ECN) is the
     * EA's problem: it is the only party that can see the symbol list.
     */
    pair: String(row.symbol).replace(/[^A-Za-z]/g, '').toUpperCase(),
    bar: Math.trunc(num(row.bar_time) ?? 0),
    side,
    entry,
    sl,
    tp,
    ...(be ? { beStop } : {}),
    hit,
    be,
  };
}

/** The whole feed. */
export function eaPayload(rows, { now = Date.now() } = {}) {
  return {
    v: EA_VERSION,
    serverTime: Math.floor(now / 1000),
    open: (Array.isArray(rows) ? rows : []).map(eaSignal).filter((s) => s !== null),
  };
}

/**
 * Whether a request may read the feed.
 *
 * EA_TOKENS is a comma-separated list rather than one secret, so a key can
 * be issued per user and one of them revoked by editing a variable — no
 * table, and no rotating everybody to cut off one person. Compared in
 * constant time, every candidate, with no early exit on the first match:
 * returning sooner for a token that shares a prefix is a timing oracle.
 *
 * Closed by default. With EA_TOKENS unset the feed refuses everything, so a
 * deployment that has not been set up cannot be followed by whoever finds
 * it first.
 */
export function eaTokenOk(headers, env = process.env) {
  const offered = bearerOf(headers);
  if (!offered) return false;
  const allowed = String(env.EA_TOKENS ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  let ok = false;
  for (const candidate of allowed) if (secretsMatch(offered, candidate)) ok = true;
  return ok;
}
