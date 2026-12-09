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
import { closeTrade, countPushSubs, getSetting, openTrades, putSetting } from './db.mjs';
import { ENTRIES_KEY, FREEZES_KEY, readEntries, readFreezes, validateEntries, validateFreezes } from './settings.mjs';
import { formatResolution, notify } from './notify.mjs';
import { pipsOf } from './strategy.bundle.mjs';
import { pushAll, pushConfig } from './push.mjs';
import { runBacktest } from './backtest.mjs';

/**
 * Read which entries are switched on.
 *
 * Always answers, even on a database where the row has never been written:
 * absent means the code's defaults, which is the state every deployment
 * starts in.
 */
export async function readEntrySwitches(env = process.env) {
  return readEntries(await getSetting(ENTRIES_KEY, env));
}

/**
 * Switch an entry on or off.
 *
 * Refuses to turn BOTH off. A scanner that cannot produce a signal is not
 * a configuration - it would look exactly like a quiet market, and whoever
 * set it would have no way to tell the difference a week later.
 */
export async function setEntrySwitches(input, env = process.env) {
  const entries = validateEntries(input);
  if (entries === null) {
    return {
      ok: false,
      error: 'BAD_ENTRIES',
      errorMessage: 'At least one entry must stay on, or the scanner can never produce a signal.',
    };
  }
  await putSetting(ENTRIES_KEY, entries, env);
  return { ok: true, entries };
}


/**
 * The freeze windows as stored.
 *
 * Windows that have already ended are left in the row until the next save
 * rather than being dropped on read: a read is not the moment to change
 * what is stored, and the page is clearer showing this morning's entries
 * greyed out than silently losing them mid-day.
 */
export async function readFreezeWindows(env = process.env) {
  return { ok: true, freezes: readFreezes(await getSetting(FREEZES_KEY, env)) };
}

/**
 * Replace the freeze windows.
 *
 * The whole list is sent each time rather than added to one at a time: the
 * page holds the list the operator is looking at, and a partial update
 * would let two tabs quietly undo each other.
 *
 * Windows that have already ended are dropped here, so the row does not
 * grow for ever and yesterday's notes clear themselves.
 */
export async function setFreezeWindows(input, env = process.env, now = Date.now()) {
  const checked = validateFreezes(input, now);
  if (!checked.ok) return { ok: false, error: 'BAD_FREEZE', errorMessage: checked.error };
  await putSetting(FREEZES_KEY, checked.windows, env);
  return { ok: true, freezes: checked.windows };
}

/**
 * Whether push is configured, and how many devices are subscribed.
 *
 * The count is the useful half. "Is push working?" and "is anybody actually
 * subscribed?" are different questions, and before this the answer to the
 * second lived only in the database - so a notifier reaching nobody looked
 * exactly like a notifier that was broken.
 */
export async function pushStatus(env = process.env) {
  const cfg = pushConfig(env);
  if (!cfg.enabled) return { ok: true, enabled: false, subscribers: 0 };
  return { ok: true, enabled: true, subscribers: await countPushSubs(env) };
}

/**
 * Send a test notification.
 *
 * IT GOES TO EVERY SUBSCRIBER. There is no way to push to one person - a
 * subscription carries no identity, by design (see db/migrations/0015) - so
 * the message is worded as an unmistakable test rather than as a realistic
 * signal. Being able to fire a convincing fake trade at a live audience from
 * one button is not a capability worth having.
 *
 * It returns the full send summary rather than just ok/not: "sent 0, failed 0,
 * subscribers 0" and "sent 0, failed 3" are completely different problems, and
 * collapsing them into "did not work" is how an afternoon gets lost.
 */
export async function sendTestPush(env = process.env) {
  const cfg = pushConfig(env);
  if (!cfg.enabled) {
    return { ok: false, error: 'PUSH_OFF', errorMessage: 'Push is not configured on this deployment.' };
  }
  const result = await pushAll([{ kind: 'test', at: Date.now() }], env);
  return { ok: true, result };
}

/**
 * Replay the strategy over the last two months with the given entries on.
 *
 * Admin-only and deliberately so: it makes six Twelve Data requests for
 * thousands of bars each, and the keys it spends are the ones the live
 * scanner needs. The entries are validated through the SAME function the
 * live switches use, so a backtest cannot be run on a configuration the
 * system would refuse to trade.
 */
export async function backtest(input, env = process.env) {
  const entries = validateEntries(input);
  if (entries === null) {
    return {
      ok: false,
      error: 'BAD_ENTRIES',
      errorMessage: 'At least one entry must be on, or there is nothing to test.',
    };
  }
  return { ok: true, result: await runBacktest({ entries, env }) };
}

/**
 * Outcomes a human may record. 'open' is not one: that is not a close.
 *
 * 'profit' and 'loss' are REQUEST words, not stored ones. It means "I took this off in
 * profit at my price, short of the next target" — the case where TP1 sits 55
 * pips out, price stalls at 35, and waiting for the level means handing the
 * 35 back. It is stored as an ordinary tp<n>, so nothing downstream has to
 * learn a new result and the row carries no mark of having been settled by
 * hand. What makes it different from picking 'tp1' is only which price the
 * pips are counted from: this one uses the price typed in.
 */
export const MANUAL_RESULTS = ['profit', 'loss', 'tp1', 'tp2', 'tp3', 'sl', 'be', 'expired'];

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
  const targetList = Array.isArray(trade.targets) ? trade.targets.map(Number).filter(Number.isFinite) : [];

  /**
   * A discretionary profit-take has two things to check that a target close
   * does not, because here the PRICE is the claim rather than the level.
   */
  if (result === 'profit') {
    const entry = Number(trade.entry);
    const long = String(trade.direction).toUpperCase() === 'LONG';
    const ahead = long ? price - entry : entry - price;
    if (!(ahead > 0)) {
      return {
        ok: false,
        error: 'NOT_IN_PROFIT',
        errorMessage: `${price} is not in profit on a ${long ? 'long' : 'short'} from ${entry}. Record a stop or a break-even instead.`,
      };
    }
    /**
     * Short of the next target, or the next target was genuinely reached and
     * this is the wrong outcome. Refused rather than quietly accepted: the
     * stored level is the exact figure the scanner would have written, so
     * taking the typed price there would record a WORSE number than the
     * truth and call it the result.
     */
    const next = targetList[hit];
    if (next !== undefined) {
      const reachedNext = long ? price >= next : price <= next;
      if (reachedNext) {
        return {
          ok: false,
          error: 'REACHED_TARGET',
          errorMessage: `${price} is at or beyond TP${hit + 1} (${next}), so close it as tp${hit + 1} — that records the target's own price rather than an approximation of it.`,
        };
      }
    }
  }

  /**
   * A discretionary CUT: out at a price of your choosing, behind entry but
   * short of the stop. The mirror of 'profit', and it exists for the same
   * reason — the market turned and waiting for the stop would hand back
   * pips that are still there.
   */
  if (result === 'loss') {
    const entry = Number(trade.entry);
    const stop = Number(trade.stop_loss);
    const long = String(trade.direction).toUpperCase() === 'LONG';
    const behind = long ? entry - price : price - entry;
    if (!(behind > 0)) {
      return {
        ok: false,
        error: 'NOT_AT_A_LOSS',
        errorMessage: `${price} is not behind entry on a ${long ? 'long' : 'short'} from ${entry}. Record a profit-take or a break-even instead.`,
      };
    }
    /**
     * At or past the stop is a stop, and refused for the same reason a
     * profit-take past its target is: the stop is a stored level, so
     * recording the typed price would log a slightly different number and
     * call it the result. 'sl' credits the stop's own price.
     */
    const reachedStop = long ? price <= stop : price >= stop;
    if (reachedStop) {
      return {
        ok: false,
        error: 'REACHED_STOP',
        errorMessage: `${price} is at or beyond the stop (${stop}), so close it as sl — that records the stop's own price rather than an approximation of it.`,
      };
    }
  }

  if (hit > 0 && result !== 'profit' && !result.startsWith('tp')) {
    return {
      ok: false,
      error: 'CONTRADICTS_FILLS',
      errorMessage: `This trade has banked ${hit} target${hit === 1 ? '' : 's'}, so the exit rule would record it as tp${hit}. It cannot be closed as '${result}'.`,
    };
  }

  /**
   * The outcome chosen IS the count of targets banked.
   *
   * Closing as tp2 a trade the scanner only ever saw reach tp1 is the
   * ordinary case — it is why this exists — so the row has to end up saying
   * two, not one. Writing result='tp2' while leaving targets_hit at 1 would
   * put a row in the table that disagrees with itself, and every count that
   * reads targets_hit would be wrong about it.
   */
  const tpMatch = /^tp([123])$/.exec(result);
  /**
   * A profit-take banks whatever it had already banked, and at least one:
   * the position came off in profit, so the row has to read as a winner.
   * Closing the remainder of a trade that already took TP1 keeps it a tp1 —
   * it reached one target and then the rest was taken by hand.
   */
  // A cut at a loss banks nothing, and CONTRADICTS_FILLS above has already
  // refused it on a trade that banked a target, so `hit` is zero here.
  const finalHit = result === 'profit' ? Math.max(hit, 1) : tpMatch ? Number(tpMatch[1]) : hit;
  if (finalHit < hit) {
    return {
      ok: false,
      error: 'BACKWARDS',
      errorMessage: `This trade has already banked ${hit} targets. Closing it as '${result}' would record fewer than it reached.`,
    };
  }

  /**
   * What goes in the `result` column. Two request words are not already
   * one, and each stores as the ordinary outcome it is: a profit-take as
   * the tp<n> the row now stands at, a cut as 'sl'.
   *
   * A cut IS a losing trade — it just lost less than the stop would have.
   * Storing it as 'sl' with its real, smaller pip figure is exactly how
   * 'profit' stores as tp<n> with its real, smaller one: the category is
   * true and the number is true, and no count, filter or image has to learn
   * a new result or know a human was involved.
   */
  const stored = result === 'profit' ? `tp${finalHit}` : result === 'loss' ? 'sl' : result;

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
      result: stored,
      exitPrice: result === 'expired' ? null : price,
      exitAt: result === 'expired' ? null : nowSeconds,
      /**
       * Bars held, from the entry bar to now on the trade's own timeframe.
       * Derived rather than asked for: it is a fact about the clock, not a
       * judgement, and a caller should not be able to state it.
       */
      barsHeld: barsBetween(Number(trade.bar_time), nowSeconds, trade.timeframe),
      resultPips,
      targetsHit: finalHit,
    },
    env,
  );

  if (!closed) {
    return { ok: false, error: 'NOT_OPEN', errorMessage: 'The trade was already closed.' };
  }

  /**
   * Announce it, exactly as the scanner would have.
   *
   * A trade settled here is a real outcome and the group has been following
   * it — being told about every close EXCEPT the ones a person had to step
   * in for is the worst possible gap. The message is built by the same
   * formatter the resolver uses, so a manual tp2 reads "TP2 banked" like
   * any other.
   *
   * The one thing it does NOT do is claim a level that price never traded.
   * A profit-take short of TP1 is announced as "closed in profit" with its
   * real pips: the group was given TP1 as a published number, so telling
   * them it banked while quoting a smaller figure is a mismatch anyone can
   * check in one glance, and the whole value of these messages is that they
   * can be trusted without checking. The stored row still says tp<n> and
   * still carries no mark of a human — what changes is the wording of one
   * message, not the history.
   *
   * Sent AFTER the write and never allowed to undo it: the row is the
   * product and the message is a courtesy, so a dead Telegram reports
   * itself in the response rather than failing the close.
   */
  const notified = await notify(
    [
      formatResolution(trade, {
        result: stored,
        resultPips,
        exitPrice: result === 'expired' ? null : price,
        // Both discretionary closes are announced at the price taken
        // rather than as a published level — see formatResolution.
        atOwnPrice: result === 'profit' || result === 'loss',
      }),
    ],
    env,
  );

  return {
    ok: true,
    id,
    result: stored,
    targetsHit: finalHit,
    exitPrice: result === 'expired' ? null : price,
    resultPips,
    notified,
  };
}

const TIMEFRAME_SECONDS = { '30M': 1800, '1H': 3600, '4H': 14400, '1D': 86400 };

function barsBetween(barTime, nowSeconds, timeframe) {
  const step = TIMEFRAME_SECONDS[timeframe];
  if (!step || !Number.isFinite(barTime)) return null;
  return Math.max(0, Math.floor((nowSeconds - barTime) / step));
}
