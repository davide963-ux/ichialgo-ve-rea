/**
 * Closing a trade by hand.
 *
 * WHY THIS EXISTS
 * ───────────────
 * The resolver decides a trade from the candles it holds, and there are
 * cases it cannot: a gap through the stop that the feed smoothed over, a
 * position left running when the rule that opened it has been retired, a
 * trade closed on the broker for a reason the chart does not show. Without
 * a way to settle those, they sit at 'open' for ever, hold their pair
 * silent — one trade per pair — and quietly stop the system taking new
 * signals on it.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * ────────────────────────────────
 * It does not mark the row as manually closed. A row closed here is written
 * exactly as the scanner would write it, by request, so the history and the
 * statistics read it as any other result. The consequence is worth stating
 * plainly: nothing afterwards can tell whether a given result came from the
 * rule or from a judgement call, so any later measurement of the strategy's
 * own edge includes both.
 *
 * WHAT IT WILL NOT LET YOU WRITE
 * ──────────────────────────────
 * A trade that has banked a target cannot be recorded as a stop-out. That is
 * not a policy, it is what the exit engine guarantees: once a target fills,
 * `outcomeOf` reports `tp<n>` whatever happens to the remainder. Allowing
 * 'sl' on such a row would put a number in the table that the rule itself
 * could never produce.
 */
import { closeTrade, openTrades } from './db.mjs';
import { pipsOf } from './strategy.bundle.mjs';

/** Outcomes a human may record. 'open' is not one: that is not a close. */
export const MANUAL_RESULTS = ['tp1', 'tp2', 'tp3', 'sl', 'be', 'expired'];

/**
 * Pips for a trade closed by hand.
 *
 * A trade is credited with the distance from its entry to the FURTHEST
 * level it reached — the same rule the resolver and the backtest apply, so
 * a row written here reads like any other.
 *
 * WHICH PRICE THAT IS DEPENDS ON THE OUTCOME CHOSEN
 * ─────────────────────────────────────────────────
 * For a target, it is that target's STORED price, not the price typed in.
 * The usual reason to close by hand is that price reached a level the
 * scanner did not see, so the level is the fact and the typed price is an
 * approximation of where you got out; crediting the stored target keeps the
 * figure identical to what the scanner would have written had it caught it.
 *
 * For a stop or a break-even, no target was reached, so the price typed in
 * IS the furthest the trade got and is what it is credited with.
 */
export function manualPips({ symbol, direction, entry, stop, exitPrice, targets, result }) {
  const level = levelFor(targets, result, exitPrice);
  if (level === null) return null;
  return pipsOf(symbol, direction, Number(entry), Number(stop), Number(level), 0);
}

/** The price a given outcome is credited at. */
function levelFor(targets, result, exitPrice) {
  const list = Array.isArray(targets) ? targets.map(Number).filter(Number.isFinite) : [];
  const m = /^tp([123])$/.exec(String(result));
  if (m) {
    const idx = Number(m[1]) - 1;
    // Fall back to the typed price when the row predates three targets.
    if (idx < list.length) return list[idx];
    return Number.isFinite(Number(exitPrice)) ? Number(exitPrice) : null;
  }
  return Number.isFinite(Number(exitPrice)) ? Number(exitPrice) : null;
}

/**
 * Close one open trade at a price.
 *
 * Returns `{ ok: true, ... }` or `{ ok: false, error, errorMessage }`. The
 * trade is looked up rather than trusted from the request: the entry, stop
 * and banked state must come from the row, or a caller could post any
 * numbers it liked and the pip figure would be fiction.
 */
export async function closeByHand({ id, result, exitPrice, now = Date.now() }, env = process.env) {
  if (!id || typeof id !== 'string') {
    return { ok: false, error: 'BAD_REQUEST', errorMessage: 'A trade id is required.' };
  }
  if (!MANUAL_RESULTS.includes(result)) {
    return {
      ok: false,
      error: 'BAD_RESULT',
      errorMessage: `result must be one of ${MANUAL_RESULTS.join(', ')}.`,
    };
  }

  const price = Number(exitPrice);
  // 'expired' is the one outcome with no price: it means "this system never
  // saw how it ended", and inventing a number would be worse than a null.
  const needsPrice = result !== 'expired';
  if (needsPrice && (!Number.isFinite(price) || price <= 0)) {
    return { ok: false, error: 'BAD_PRICE', errorMessage: 'A positive exit price is required.' };
  }

  const trade = (await openTrades(env)).find((t) => t.id === id);
  if (!trade) {
    return {
      ok: false,
      error: 'NOT_OPEN',
      errorMessage: 'No open trade with that id — it may already have been closed.',
    };
  }

  const hit = Number(trade.targets_hit ?? 0) || 0;
  if (hit > 0 && !result.startsWith('tp')) {
    return {
      ok: false,
      error: 'CONTRADICTS_FILLS',
      errorMessage: `This trade has banked ${hit} target${hit === 1 ? '' : 's'}, so the exit rule would record it as tp${hit}. It cannot be closed as '${result}'.`,
    };
  }

  const targets = Array.isArray(trade.targets) ? trade.targets : [];
  const nowSeconds = Math.floor(now / 1000);
  const resultPips =
    result === 'expired'
      ? null
      : manualPips({
          symbol: trade.symbol,
          direction: trade.direction,
          entry: trade.entry,
          stop: trade.stop_loss,
          exitPrice: price,
          targets,
          result,
        });

  const closed = await closeTrade(
    {
      id,
      result,
      exitPrice: result === 'expired' ? null : price,
      exitAt: result === 'expired' ? null : nowSeconds,
      /**
       * Bars held, from the entry bar to now on the trade's own timeframe.
       * Derived rather than asked for: it is a fact about the clock, not a
       * judgement, and a caller should not be able to state it.
       */
      barsHeld: barsBetween(Number(trade.bar_time), nowSeconds, trade.timeframe),
      resultPips,
      targetsHit: hit,
    },
    env,
  );

  if (!closed) {
    return { ok: false, error: 'NOT_OPEN', errorMessage: 'The trade was already closed.' };
  }
  return { ok: true, id, result, exitPrice: result === 'expired' ? null : price, resultPips };
}

const TIMEFRAME_SECONDS = { '30M': 1800, '1H': 3600, '4H': 14400, '1D': 86400 };

function barsBetween(barTime, nowSeconds, timeframe) {
  const step = TIMEFRAME_SECONDS[timeframe];
  if (!step || !Number.isFinite(barTime)) return null;
  return Math.max(0, Math.floor((nowSeconds - barTime) / step));
}
