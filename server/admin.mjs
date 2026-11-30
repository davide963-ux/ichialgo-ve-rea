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
 * Pips for a trade closed part-way through its scale-out.
 *
 * The banked fraction is already realised and is carried as it stands. Only
 * what is STILL in the market closes at `exitPrice`, so the remaining pips
 * are weighted by the fraction that is left — closing a trade that has
 * already taken two of three targets does not realise a third exit at full
 * size.
 */
export function manualPips({ symbol, direction, entry, stop, exitPrice, targetsCount, targetsHit, bankedPips }) {
  const total = Number(targetsCount) > 0 ? Number(targetsCount) : 1;
  const hit = Math.min(Math.max(Number(targetsHit) || 0, 0), total);
  const remaining = (total - hit) / total;
  const banked = Number.isFinite(Number(bankedPips)) ? Number(bankedPips) : 0;
  if (remaining === 0) return banked; // everything was already out
  const slice = pipsOf(symbol, direction, Number(entry), Number(stop), Number(exitPrice), 0);
  if (slice === null) return null;
  return banked + slice * remaining;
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
          targetsCount: targets.length,
          targetsHit: hit,
          bankedPips: trade.banked_pips,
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
