/**
 * Server-side scanner: the thing that makes the signal history exist.
 *
 *   trigger (GitHub Actions, on a schedule)
 *        │  POST /api/scan   Authorization: Bearer SCANNER_TOKEN
 *        ▼
 *   runScan()
 *        │
 *        ├── per pair ─▶ Yahoo candles ─▶ analyseIchimoku()     (the bundle:
 *        │                                                       the browser's
 *        │                                                       own code)
 *        │                     │
 *        │                     ├─▶ recent closed bars ─▶ ticket
 *        │                     │        └─▶ insert (on conflict do nothing)
 *        │                     │
 *        │                     └─▶ bars after an OPEN trade ─▶ stepExit()
 *        │                              └─▶ close it, in pips
 *        ▼
 *   Neon
 *
 * WHY A SERVER SCANNER AT ALL
 * ───────────────────────────
 * The strategy runs in the browser, which means it only runs while a tab is
 * open. A history assembled that way records when somebody was looking at the
 * site, not what the market did — and this project has already thrown away a
 * table of 421 such rows for exactly that reason. The scanner closes that gap:
 * it runs whether or not anyone is watching.
 *
 * WHY NOT A VERCEL CRON
 * ─────────────────────
 * Hobby plans allow one cron firing a day, accurate to the hour. A 30-minute
 * strategy needs better than that, so the trigger is a GitHub Actions
 * schedule (see .github/workflows/scan.yml) which this route simply answers.
 * Nothing here depends on the trigger being punctual — see the lookback below.
 *
 * THE RULES IT SHARES WITH THE BACKTEST
 * ─────────────────────────────────────
 * These are not re-implemented here. They are imported, so there is one
 * answer and not two:
 *
 *   1. ENTRY IS THE SIGNAL BAR'S CLOSE — a price that traded by definition,
 *      so there is no fill rule and no 'nofill' outcome. The previous
 *      strategy rested a limit at the EMA and had to decide whether each bar
 *      had reached it; a third had not, and filling them anyway was worth
 *      about a fifth of the stop per trade of fiction.
 *   2. THE TRADE IS LIVE FROM THE NEXT BAR. The fill is at the signal bar's
 *      close, so nothing in that bar can decide the trade in either
 *      direction.
 *   3. SAME-BAR AMBIGUITY GOES TO THE STOP. `stepExit` decides this, and it
 *      is the backtest's own function.
 *
 * WHY IT RE-READS BARS IT HAS ALREADY SEEN
 * ────────────────────────────────────────
 * `lookbackBars` makes every run cover the last few closed bars rather than
 * only the newest. Scheduled triggers are late, skipped and occasionally
 * bunched; a scanner that only ever looked at the newest bar would lose a
 * signal every time that happened. Re-reading is free because the signal id
 * is deterministic and the insert is ON CONFLICT DO NOTHING, so a bar seen
 * five times produces one row.
 */
import {
  analyseIchimoku,
  ICHIMOKU,
  isForexOpen,
  minBars,
  PAIRS,
  STRATEGY_CONFIG,
  TIMEFRAME_SECONDS,
  parseTdSeries,
  parseYahooChart,
  openExit,
  pipSize,
  pipsOf,
  stepExit,
  tdSeriesQuery,
  ticketLevels,
  yahooQuery,
} from './strategy.bundle.mjs';
import { YAHOO_REST_DEFAULT, YAHOO_UA } from './yahoo.mjs';
import { readConfig } from './api.mjs';
import { advanceTrade, armBreakEven, closeTrade, finishRun, getSetting, openTrades, recordSignals, savePrices, startRun } from './db.mjs';
import { ENTRIES_KEY, FREEZES_KEY, frozenAt, quietAt, readEntries, readFreezes } from './settings.mjs';
import { notify, telegramTextOf } from './notify.mjs';
import { pushAll } from './push.mjs';

/**
 * Bars to fetch per pair.
 *
 * Ichimoku needs 78 before it reports anything — Senkou B's 52 plus the
 * 26-bar displacement, so a cloud is actually in effect at the bar being
 * judged — which leaves 300 with more than two hundred bars of signals
 * inside every window, far more than `lookbackBars` ever reconsiders.
 */
const CANDLE_COUNT = 300;

export function scannerConfig(env = process.env) {
  return {
    timeframe: env.SCAN_TIMEFRAME || STRATEGY_CONFIG.scanTimeframe,
    /**
     * How many recently-closed bars each run reconsiders.
     *
     * SIZED FROM WHAT GITHUB ACTUALLY DELIVERS, NOT FROM THE CRON
     * ──────────────────────────────────────────────────────────
     * The workflow asks for a run every 15 minutes. Measured over the first
     * 81 hours of real scheduling, GitHub delivered 12 — one every 7.4 hours
     * on average, the widest gap 9.4 hours. Scheduled workflows are queued at
     * low priority and dropped under load, and a once-every-15-minutes
     * schedule on a public repository is throttled hard.
     *
     * The first version used four bars: two hours on 30M. Against 8-hour
     * gaps that meant most closed bars were never looked at, so the history
     * would have had holes through it even once the provider was fixed.
     *
     * 48 bars is 24 hours on 30M — comfortably past the worst observed gap,
     * with room for GitHub getting worse. It costs NOTHING extra: the same
     * 300 candles are already fetched (150 hours on 30M, so the window is
     * well inside them), and the signal id is deterministic with ON CONFLICT
     * DO NOTHING, so re-reading a bar writes nothing the second time.
     *
     * The limit is the candle window, not this number: a bar older than the
     * 300 fetched cannot be recovered whatever the lookback says.
     */
    lookbackBars: Math.max(1, Number(env.SCAN_LOOKBACK_BARS ?? 48) || 48),
    /**
     * How old a bar may be and still OPEN a trade.
     *
     * The lookback above exists so a gap in scanning is caught up. That is
     * right for history and wrong for trading: after an outage it handed the
     * group two NZD/USD entries whose bars had closed seventeen and
     * twenty-three hours earlier, as if they had just fired. Nobody can take
     * an entry from yesterday, and the EA's own slip rule refuses them,
     * so announcing them is noise that looks like a signal.
     *
     * Two bars, so a missed scan or two still recovers, and a day does not.
     */
    maxSignalAgeBars: Math.max(1, Number(env.SCAN_MAX_SIGNAL_AGE_BARS ?? 2) || 2),
    /**
     * Which candle source to ask first. Comma separated, names from
     * PROVIDERS. Overridable so the order can be flipped from the dashboard
     * the day Yahoo starts answering again, or Twelve Data stops.
     */
    /**
     * Scan even when the market is shut. For tests, which run against
     * historical fixtures on whatever day they happen to run, and for a
     * manual catch-up after an outage that spanned a Friday close.
     */
    scanWhenClosed: env.SCAN_WHEN_CLOSED === '1' || env.SCAN_WHEN_CLOSED === 'true',
    providerOrder: (env.SCAN_PROVIDER_ORDER?.trim()
      ? env.SCAN_PROVIDER_ORDER.split(',')
      : ['twelvedata', 'yahoo']
    )
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.length > 0),
    /**
     * Bars opening before this are indicator history and nothing else: no
     * signal is produced from them and no position is opened on them.
     *
     * The stored signals were wiped (db/migrations/0008) so the history
     * could restart with nothing open, and this is what makes that restart
     * real. Without it the detector re-derives its whole 300-bar window on
     * the next run and re-opens trades from bars that predate the reset —
     * which is the state the wipe was asked to clear.
     *
     * 2026-11-30T00:00:00Z is the Monday the history restarts on. Once that
     * is comfortably in the past the setting is inert, because every bar is
     * after it; it is left in place rather than deleted so the restart date
     * stays on the record, and `SCAN_SIGNALS_FROM` moves it without a code
     * change. An unparseable value is ignored rather than silently treated
     * as 1970, which would quietly lift the cutoff altogether.
     */
    signalsFrom: (() => {
      const raw = (env.SCAN_SIGNALS_FROM ?? '2026-11-30T00:00:00Z').trim();
      if (raw === '' || raw.toLowerCase() === 'none') return null;
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    })(),
    yahooRest: (env.YAHOO_REST_URL || YAHOO_REST_DEFAULT).trim(),
    /** Twelve Data: the fallback when Yahoo refuses. Keys come from the same
     *  pooled configuration the proxy uses, so there is one place to add one. */
    td: readConfig(env).twelvedata,
    /** Pairs to scan. Defaults to the app's own list, so the two cannot drift. */
    symbols: (env.SCAN_SYMBOLS?.trim() ? env.SCAN_SYMBOLS.split(',').map((s) => s.trim()) : PAIRS.map((p) => p.symbol)),
  };
}

/**
 * Candles straight from Yahoo — no proxy hop.
 *
 * The browser goes through /api/yahoo-chart because a browser cannot set a
 * User-Agent and should not know upstream URLs. This runs on the server, so
 * it talks to Yahoo directly and parses the body with `parseYahooChart`,
 * which is the browser's own parser.
 */
async function fetchFromYahoo(symbol, timeframe, base, signal) {
  const url = `${base}/v8/finance/chart/?${yahooQuery(symbol, timeframe, CANDLE_COUNT)}`;
  const res = await fetch(url, { headers: { 'User-Agent': YAHOO_UA, Accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`Yahoo ${res.status} for ${symbol}`);
  return parseYahooChart(await res.json(), symbol, timeframe, CANDLE_COUNT);
}

/**
 * Candles from Twelve Data, trying each pooled key in turn.
 *
 * Failover is deliberately simple compared with the proxy's credit meter:
 * one exhausted or revoked key must not take the whole scan down, hence the
 * loop over every key.
 *
 * THE BUDGET IS NOW THE BINDING CONSTRAINT, WHICH IT DID NOT USE TO BE.
 * This said "a few times an hour, so the budget is never the binding
 * constraint" and that was true when the cron ran every fifteen minutes.
 * At five minutes it is twelve scans an hour across six pairs -- about
 * 1,700 Twelve Data calls a day against a 4,800 free-tier ceiling -- and
 * the website's quote polling used to share the keys; see websiteKeys.
 * With Yahoo rate-limiting this host's whole IP range, every one of those
 * calls lands here, and scans start failing when no key is free at that
 * instant. The failover below is what makes those failures intermittent
 * rather than total, which is also what makes them easy to miss.
 *
 * Twelve Data reports failures inside the body with HTTP 200, so
 * `parseTdSeries` throws on those too — a 429 on key #1 must move to key #2,
 * not be read as "no candles".
 */
/**
 * `bars` is a parameter rather than always CANDLE_COUNT because the backtest
 * needs months of history where a scan needs 300. The key failover and the
 * parsing are shared deliberately: a backtest that fetched its candles its
 * own way would be measuring a different feed than the one that trades.
 */
export async function fetchFromTwelveData(symbol, timeframe, td, signal, bars = CANDLE_COUNT) {
  if (td.keys.length === 0) throw new Error('no Twelve Data API key configured');
  const qs = tdSeriesQuery(symbol, timeframe, bars);
  let last;
  for (const key of td.keys) {
    try {
      const res = await fetch(`${td.rest}/time_series?${qs}&apikey=${encodeURIComponent(key)}`, {
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!res.ok) throw new Error(`Twelve Data ${res.status}`);
      return parseTdSeries(await res.json(), symbol);
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`Twelve Data: ${last?.message || last}`);
}

/** Each candle source, behind one signature. */
const PROVIDERS = {
  twelvedata: (symbol, timeframe, cfg, signal) => fetchFromTwelveData(symbol, timeframe, cfg.td, signal),
  yahoo: (symbol, timeframe, cfg, signal) => fetchFromYahoo(symbol, timeframe, cfg.yahooRest, signal),
};

/**
 * Candles, from the first source that will give them.
 *
 * TWELVE DATA FIRST, YAHOO AS THE FALLBACK
 * ────────────────────────────────────────
 * It was the other way round, on the reasoning that Yahoo is free and
 * Twelve Data's budget would never be the binding constraint. Yahoo's chart
 * endpoint is unofficial and rate-limits datacentre IP ranges: from a
 * browser on a home connection it is fine, which is why the app still uses
 * it there, but from a serverless function it answers 429 to every pair of
 * every run, and has done for days. Trying it first bought nothing and cost
 * a failed round trip per pair before the real source was asked.
 *
 * So the paid, reliable source leads and the free one catches what it
 * cannot serve. The cost is real and worth stating: Twelve Data's free tier
 * is 800 calls per key per day and seven pairs every five minutes is about
 * 2,000 a day. The website has keys of its own (see websiteKeys), so visitors
 * cannot spend these. The budget IS the constraint now, and SCAN_PROVIDER_ORDER exists so this can be
 * flipped back without a deploy if Yahoo ever starts answering again.
 *
 * PARKING IS SYMMETRIC, WHICH IT WAS NOT BEFORE
 * ─────────────────────────────────────────────
 * Only Yahoo used to be parked after a refusal. With Twelve Data leading
 * that is the wrong way round: it tries every key in turn, so a day with
 * all keys exhausted would spend six attempts per pair, for every pair,
 * before falling through — dozens of round trips to be told what the first
 * one already said. Either source now gets one chance per RUN.
 */
async function fetchCandles(symbol, timeframe, cfg, state, signal) {
  const reasons = [];
  for (const name of cfg.providerOrder) {
    const fetcher = PROVIDERS[name];
    if (!fetcher) continue;
    if (state.parked[name]) {
      reasons.push(`${name} parked (${state.parked[name]})`);
      continue;
    }
    try {
      const candles = await fetcher(symbol, timeframe, cfg, signal);
      state.used = name;
      return candles;
    } catch (err) {
      const why = String(err?.message || err);
      state.parked[name] = why;
      reasons.push(why);
    }
  }
  // Name every source that refused, or a run that failed everywhere reads
  // as one provider's problem when the other went first.
  throw new Error(reasons.join(' | ') || 'no candle provider configured');
}

/**
 * Turn a detected signal into the row the database stores.
 *
 * Returns null when the signal produces no usable ticket — levels that round
 * to a zero stop distance on a 2-digit pair, for instance. A signal with no
 * ticket cannot be measured, and a history of unmeasurable rows is a log, not
 * a record.
 *
 * Every row starts at 'open'. Under the previous strategy this function also
 * had to decide whether the entry filled and whether the entry bar stopped
 * the trade out on the spot; both questions are gone with the resting limit.
 * The fill is the bar's close, so the bar is over, and the first candle that
 * can decide anything is the next one — which `resolveOpenTrade` handles on
 * this run or a later one.
 */
export function signalRow(signal, detectedAt) {
  const levels = ticketLevels(signal);
  if (!levels) return null;

  const { direction, entry, stop, target } = levels;

  return {
    id: signal.id,
    strategy: signal.strategy,
    symbol: signal.symbol,
    timeframe: signal.timeframe,
    bar_time: signal.barTime,
    detected_at: Math.floor(detectedAt / 1000),
    source: signal.source,

    // The lines as they stood on the signal bar, and the range the stop came
    // from. Stored rather than recomputed: a later candle window would give
    // different numbers and answer a different question.
    kumo: signal.kumo,
    kijun: signal.kijun,
    tenkan: signal.tenkan,
    senkou_a: signal.senkouA,
    senkou_b: signal.senkouB,
    senkou_ahead_a: signal.senkouAheadA,
    senkou_ahead_b: signal.senkouAheadB,
    distance_pips: signal.distancePips,
    range_pips: signal.rangePips,
    cloud_pips: signal.cloudPips,

    /**
     * The conditions as the detector stated them, not as named columns. A
     * breakout and a pullback do not require the same conditions, or the same
     * NUMBER of them, so a fixed set of boolean columns cannot hold both —
     * see db/migrations/0003_strategies.sql.
     */
    entry_type: signal.entryType,
    score: signal.score,
    checks_total: signal.checksTotal,
    checks: signal.checks,

    direction,
    entry,
    stop_loss: stop,
    take_profit: target,
    stop_pips: Math.abs(entry - stop) / pipSize(signal.symbol),
    targets: levels.targets,
    break_even: levels.breakEven,
    break_even_stop: levels.breakEvenStop,

    result: 'open',
    exit_price: null,
    exit_at: null,
    bars_held: null,
    result_pips: null,
  };
}

/**
 * Walk the bars after an open trade's entry and see whether price decided.
 *
 * Pure: candles and the trade in, an outcome or null out. The entry bar is
 * skipped because the fill happened at its close: everything that bar did is
 * already in the past when the position opens, so crediting its high or
 * debiting its low would be resolving a trade against bars it never held.
 */
export function resolveOpenTrade(trade, candles) {
  const barTime = Math.round(Number(trade.bar_time));
  const entryIndex = candles.findIndex((c) => c.time === barTime);

  if (entryIndex === -1) {
    /**
     * Its entry bar is no longer in the window.
     *
     * Each run fetches the newest CANDLE_COUNT bars, so a trade that has not
     * resolved within that many bars scrolls out of view and can never be
     * decided again. Left alone it would sit at 'open' for ever, quietly
     * inflating the open count with trades nobody is tracking.
     *
     * So it is retired as 'expired': price may well have decided it, but this
     * system no longer holds the candles that would say how. No pip figure is
     * recorded, because inventing one — or counting it as a scratch — would
     * put a number on an outcome that was never observed.
     *
     * Only when the bar is OLDER than the window. A bar newer than every
     * candle we hold means the provider returned less history than usual, not
     * that the trade is finished, so that case waits for the next run.
     */
    const oldest = candles[0]?.time;
    if (oldest !== undefined && barTime < oldest) {
      return { done: true, result: 'expired', exitPrice: null, exitAt: null, barsHeld: null, targetsHit: 0, resultPips: null };
    }
    return null;
  }

  /**
   * The break-even move is replayed from the entry bar on every run, not
   * remembered between them. It is a pure function of the stored ticket and
   * the candles, so replaying gives the same answer every time — and it
   * avoids a column whose only job would be to disagree with the candles.
   */
  const rules = {
    direction: trade.direction,
    entry: Number(trade.entry),
    stop: Number(trade.stop_loss),
    /**
     * The three targets as they were SET, from the row. Falling back to the
     * single take_profit keeps rows written before scaling-out resolvable:
     * they ran to one target and they resolve against one.
     */
    targets: Array.isArray(trade.targets) && trade.targets.length > 0
      ? trade.targets.map(Number)
      : [Number(trade.take_profit)],
    breakEven:
      trade.break_even === null || trade.break_even === undefined ||
      trade.break_even_stop === null || trade.break_even_stop === undefined
        ? null
        : { trigger: Number(trade.break_even), stop: Number(trade.break_even_stop) },
  };
  rules.fractions =
    rules.targets.length === 1 ? [1] : rules.targets.map(() => 1 / rules.targets.length);

  let state = openExit(rules);
  /**
   * The price of the FURTHEST level reached: the last target banked, or the
   * stop/break-even it closed at if none ever banked. The trade is credited
   * with the distance from entry to that, and nothing else — the same rule
   * the backtest applies, which is what keeps the two in step.
   */
  let furthest = null;
  let hit = 0;
  let last = null;

  for (let i = entryIndex + 1; i < candles.length; i++) {
    const bar = candles[i];
    // A bar still forming can stop a trade out — the low really happened —
    // so it is NOT skipped. `complete` only matters for indicator warm-up.
    const stepped = stepExit(bar, rules, state);
    state = stepped.state;

    for (const fill of stepped.fills) {
      if (fill.at.startsWith('tp')) {
        hit++;
        furthest = fill.price;
      } else if (hit === 0) {
        // Never reached a target, so the stop is as far as it got. A stop
        // AFTER a target has banked does not walk the credit back.
        furthest = fill.price;
      }
      last = fill;
    }

    if (!stepped.done) continue;
    /**
     * Raw pips, before spread. The backtest charges one because it asks
     * "would this have been profitable"; the history records what price
     * did, and a broker's spread is not part of that.
     */
    const pips =
      furthest === null
        ? null
        : pipsOf(trade.symbol, trade.direction, Number(trade.entry), rules.stop, furthest, 0);
    return {
      done: true,
      // How FAR it got. Any target at all is a win, so a trade that banked
      // tp1 and had the rest stopped is recorded as tp1, not as a stop-out.
      result: hit > 0 ? `tp${hit}` : last.at,
      exitPrice: last.price,
      exitAt: bar.time,
      barsHeld: i - entryIndex,
      targetsHit: hit,
      resultPips: pips,
    };
  }

  /**
   * Still running — and that is NOT nothing to report.
   *
   * This used to return null here, which threw away the one thing the loop
   * had just worked out: how many targets the trade has already banked. A
   * trade that took TP1 and TP2 and is running for TP3 is two thirds closed
   * and already a winner, and the stored row said `targets_hit: null` the
   * whole way — so the card read "no target yet", the history showed
   * nothing, and no message was ever sent. The progress was recomputed and
   * discarded on every single scan.
   *
   * `null` is now reserved for "cannot say" — the entry bar is not in the
   * window — which is a different statement from "nothing has happened yet".
   */
  /**
   * Running. `bankedPips` is the distance to the furthest target reached —
   * what the trade has made so far by the same rule a closed one is judged
   * by — or null when nothing has banked.
   */
  return {
    done: false,
    targetsHit: hit,
    /**
     * Whether the stop has moved to break-even. Recomputed every run like
     * everything else here, so the database decides whether it is news —
     * see armBreakEven.
     */
    movedToBreakEven: state.movedToBreakEven === true,
    bankedPips:
      hit === 0 || furthest === null
        ? null
        : pipsOf(trade.symbol, trade.direction, Number(trade.entry), rules.stop, furthest, 0),
  };
}

/**
 * One pass: record what is new, resolve what is running.
 *
 * `source` is the trigger that asked for this scan, as authoriseScan
 * resolved it ('oidc' for the scheduled workflow, 'token' for an external
 * cron or curl). It is recorded on the run row and used for nothing else —
 * the scan itself is identical whoever asked for it, which is the property
 * that makes running two triggers against this endpoint safe.
 */
export async function runScan({ env = process.env, now = Date.now(), signal, source = null } = {}) {
  const cfg = scannerConfig(env);
  const barSeconds = TIMEFRAME_SECONDS[cfg.timeframe];

  /**
   * NOTHING HAPPENS WHILE THE MARKET IS SHUT.
   *
   * Forex runs Sunday 22:00 UTC to Friday 22:00 UTC. Scanning across the
   * weekend fetched the same Friday candles every five minutes for two
   * days, found the same nothing, and spent Twelve Data credits doing it -
   * about 570 calls a weekend against a daily ceiling that is already the
   * binding constraint.
   *
   * It returns BEFORE startRun, so no row is written either. A heartbeat
   * every five minutes for 48 hours would be 576 rows of "closed" in
   * scanner_runs, and the dashboard does not need them: scanHealth reads
   * the same market hours and says "Market closed. Last scan 2 days ago"
   * without warning about it.
   *
   * isForexOpen is the dashboard's own function, imported rather than
   * reimplemented - two answers to "is the market open" would eventually
   * disagree about Friday evening, and then either the page warns about a
   * scanner that is correctly idle or the scanner trades into a shut
   * market.
   */
  if (!cfg.scanWhenClosed && !isForexOpen(now)) {
    return {
      ok: true,
      skipped: 'market closed',
      timeframe: cfg.timeframe,
      scanned: 0,
      recorded: 0,
      resolved: 0,
      advanced: 0,
      armed: 0,
      stale: 0,
      blockedByOpen: 0,
      frozen: 0,
      errors: [],
      notified: { enabled: false, sent: 0, failed: 0 },
      detail: {},
    };
  }

  const runId = await startRun({ source }, env);

  /**
   * Which entries may open a trade, read fresh every run.
   *
   * Not cached: the whole point is that it can be flipped from the admin
   * page and take effect on the next scan rather than the next deploy.
   * One indexed read of a single row is not worth caching around.
   */
  const entries = readEntries(await getSetting(ENTRIES_KEY, env));
  /**
   * Freeze windows the operator entered by hand, read fresh every run so a
   * window added this morning applies on the next scan rather than the next
   * deploy.
   */
  const freezes = readFreezes(await getSetting(FREEZES_KEY, env));

  const errors = [];
  const perPair = {};
  let recorded = 0;
  let resolved = 0;
  /** Targets banked on trades that are still running. */
  let advanced = 0;
  /** Stops moved to break-even and announced this run. */
  let armed = 0;
  let scanned = 0;
  /**
   * Signals dropped because the database still held an open trade for that
   * pair. Expected to stay at zero: the detector already refuses to produce
   * one. A non-zero value means the detector's view and the stored history
   * have come apart, which is worth seeing in the run log.
   */
  let blockedByOpen = 0;
  /** Of the frozen rows, the ones the nightly quiet hours refused. */
  let quiet = 0;
  /** Signals refused because their bar closed inside a freeze window. */
  let frozen = 0;
  /**
   * Signals too old to open a trade on. Non-zero means scanning had a gap
   * and the catch-up found bars nobody could still trade.
   */
  let stale = 0;
  /** Trades this run closed, so they no longer block anything. */
  const closedThisRun = new Set();
  /**
   * Messages to send once the scan is done.
   *
   * Collected rather than sent inline, for two reasons. A send inside the
   * per-pair loop would put a network call for a notification between a
   * trade being closed and the next pair being fetched, so a slow Telegram
   * would slow the scan itself. And sending at the end means the ordering
   * is the order things happened across the whole run, not interleaved with
   * whatever order the pairs were fetched in.
   */
  /**
   * What the database accepted this run, as events rather than as text.
   *
   * Each notifier formats this list for itself: Telegram wants twenty lines
   * with a risk warning, a lock screen wants one line. Keeping ONE list means
   * a new kind of event cannot be wired to one channel and forgotten on the
   * other, which is exactly what two parallel arrays would eventually do.
   */
  const events = [];
  /** Candles to keep as the website's backup. See server/priceBackup.mjs. */
  const prices = [];
  /** Per-run provider state: see fetchCandles for why Yahoo is parked once. */
  const providerState = { parked: {}, used: null };

  // Fetch once per pair and use the same candles for both halves of the job.
  const open = await openTrades(env);
  const openBySymbol = new Map();
  for (const t of open) {
    if (!openBySymbol.has(t.symbol)) openBySymbol.set(t.symbol, []);
    openBySymbol.get(t.symbol).push(t);
  }

  // Every symbol that needs looking at: the ones we scan, plus any that still
  // holds an open trade even if it has since left the scan list.
  const symbols = [...new Set([...cfg.symbols, ...openBySymbol.keys()])];

  for (const symbol of symbols) {
    try {
      const candles = await fetchCandles(symbol, cfg.timeframe, cfg, providerState, signal);
      scanned++;
      prices.push({ symbol, candles: candles.map((c) => [c.time, c.open, c.high, c.low, c.close]) });

      // ── resolve what is already running ───────────────────────────────
      for (const trade of openBySymbol.get(symbol) ?? []) {
        const outcome = resolveOpenTrade(trade, candles);
        if (outcome?.done) {
          // closeTrade returns falsy if the row was already closed, so this
          // gate is what stops a trade being announced twice.
          if (await closeTrade({ id: trade.id, ...outcome }, env)) {
            resolved++;
            closedThisRun.add(trade.id);
            events.push({ kind: 'resolution', trade, outcome });
          }
        } else if (outcome) {
          /**
           * Still running. Both of these are recomputed on EVERY scan from
           * the moment they happen until the trade closes, so neither can
           * be announced from what the resolver says: the database decides
           * what is news. armBreakEven and advanceTrade each only write
           * when the row has not recorded this yet, and only a write is
           * announced. Without those gates this would post the same two
           * messages every five minutes for hours.
           *
           * Break-even FIRST, and separately rather than as an else-branch.
           * A single scan replays every bar since the entry, so one run can
           * see the stop move at one bar and a target fill at a later one;
           * reporting the lock before the target is the order they happened
           * in and the order they make sense in.
           */
          if (outcome.movedToBreakEven && (await armBreakEven({ id: trade.id }, env))) {
            /**
             * Recorded always, announced only while nothing has banked.
             *
             * Targets sit at multiples of the risk and the risk is at least
             * minStopPips, so TP1 is at or beyond the break-even trigger: a
             * trade whose target has already filled has had the better news
             * already, and "your stop is now safe" arriving after "TP1
             * banked" reads backwards. The write still happens so the state
             * is recorded once and cannot fire later.
             */
            if ((trade.targets_hit ?? 0) === 0 && outcome.targetsHit === 0) {
              armed++;
              events.push({ kind: 'breakEven', trade });
            }
          }

          if (
            outcome.targetsHit > 0 &&
            (await advanceTrade(
              { id: trade.id, targetsHit: outcome.targetsHit, bankedPips: outcome.bankedPips },
              env,
            ))
          ) {
            advanced++;
            const total = Array.isArray(trade.targets) && trade.targets.length > 0 ? trade.targets.length : 1;
            events.push({ kind: 'target', trade, targetsHit: outcome.targetsHit, total });
          }
        }
      }

      // ── record what is new ────────────────────────────────────────────
      if (!cfg.symbols.includes(symbol)) continue; // open trade only; not scanned

      const newest = candles.at(-1);
      // Only bars that have CLOSED, and only recent ones. A detector reports
      // every signal in 300 bars of history; writing all of them would
      // backfill the table with history the fixtures already cover.
      const oldest = (newest?.time ?? 0) - cfg.lookbackBars * barSeconds;

      /**
       * ONE system, both entries, on the SAME candles every run.
       *
       * This used to loop over three selectable strategies, which was a
       * misreading: OANDA's article presents its approaches as parts of one
       * method that work together, not as rivals to be scored against each
       * other. The detector now returns breakouts and pullbacks from a single
       * pass, so there is nothing here to choose between.
       */
      const rows = [];
      const { signals, reason } = analyseIchimoku(
        candles,
        symbol,
        cfg.timeframe,
        { ...ICHIMOKU, tradeFrom: cfg.signalsFrom, entries },
        now,
      );
      if (reason === 'not-enough-bars') {
        errors.push(`${symbol}: only ${candles.length} ${cfg.timeframe} candles, needs ${minBars()}`);
      } else {
        /**
         * ONE TRADE PER PAIR IS THE DETECTOR'S JOB, NOT THIS LOOP'S.
         *
         * It used to be nobody's. The scanner wrote every signal in its
         * lookback window as a separate open trade, so a busy pair could
         * hold eight at once in the stored history while the backtest — which
         * did enforce one at a time — reported one. Two systems, two answers,
         * no way to tell which was the strategy.
         *
         * `analyseIchimoku` now goes quiet from a signal until its stop or
         * target, so what arrives here is already non-overlapping.
         */
        /**
         * A BAR IS FINISHED WHEN ITS CLOCK SAYS SO, NOT WHEN THE PROVIDER
         * HAS PRINTED THE NEXT ONE.
         *
         * This used to skip any signal whose bar was the newest in the
         * response — a position test standing in for "still forming". It
         * cost a full scan interval, every time, and the delay was
         * invisible because it looked like the cron being slow.
         *
         * A 30M bar closing at 14:30:00 is complete at 14:30:00. But the
         * 14:30 bar does not exist in the feed until a tick prints in it,
         * so a scan at 14:30:43 still saw the 14:00 bar as "newest" and
         * refused it — and the signal waited for the NEXT scan. Measured
         * over a day of live rows, every signal landed 15 minutes after its
         * bar closed, never sooner, while scans were running every 13.
         *
         * Comparing the bar's own close time against the clock removes
         * that: the just-closed bar is recorded on the first scan after it
         * closes, and a genuinely forming bar is still refused because its
         * close time has not arrived.
         */
        const nowSeconds = Math.floor(now / 1000);
        for (const s of signals) {
          if (s.barTime < oldest) continue;
          if (s.barTime + barSeconds > nowSeconds) continue; // still forming
          const row = signalRow(s, now);
          if (row) rows.push(row);
        }
      }

      /**
       * The storage-level check on that claim.
       *
       * The detector simulates positions over the candles IT was given. The
       * database remembers trades from previous runs, and the two could in
       * principle disagree — a trade whose entry bar has scrolled out of the
       * window, a row written under an older build. Rather than trust the
       * agreement, a signal that would open a second position on a pair is
       * dropped and COUNTED, so a divergence shows up in the run log instead
       * of quietly becoming two open trades.
       */
      const stillOpen = (openBySymbol.get(symbol) ?? []).filter((t) => !closedThisRun.has(t.id));
      const blocked = [];
      const staleRows = [];
      const frozenRows = [];
      const admitted = [];

      /**
       * ONE OPEN TRADE PER PAIR. THE BATCH COUNTS TOO.
       *
       * The previous rule compared each row against trades the DATABASE
       * already held and nothing else, so a scan that detected two signals
       * for one pair admitted both: neither was stored yet, so neither
       * blocked the other. That is exactly how NZD/USD ended up with two
       * open trades six hours apart, recorded in the same run — a pair of
       * entries the group was told about together.
       *
       * It needs the whole lookback window to be empty of signals for the
       * pair, which it is for all but a couple of scans a day, and that is
       * why it survived this long.
       *
       * Oldest first, and only the first one admitted. Live, the earliest
       * signal is the one that would have been taken and the rest would
       * have been blocked behind it, so replaying in that order is what
       * keeps the stored history matching what the rule actually says.
       */
      const nowSeconds = Math.floor(now / 1000);
      const maxAge = cfg.maxSignalAgeBars * barSeconds;
      for (const row of [...rows].sort((a, b) => a.bar_time - b.bar_time)) {
        // Age is measured from the bar's CLOSE, which is the first moment
        // the signal could have been acted on at all.
        if (nowSeconds - (row.bar_time + barSeconds) > maxAge) {
          staleRows.push(row);
          continue;
        }
        /**
         * A freeze the operator set against the day's calendar.
         *
         * Judged on the BAR, not on the clock: the signal belongs to the
         * moment the bar closed, so a scan running late must still refuse a
         * bar that closed inside the window, and must still take one that
         * closed outside it.
         *
         * It refuses to RECORD rather than stopping the detector. The
         * detector replays one position per pair, and gating it there would
         * change which later setups exist at all — a freeze is about when a
         * trade may be taken, not about what the strategy sees. The cost is
         * the same one `stale` already has: the detector goes on simulating
         * the trade it would have opened, so the pair can stay quiet for a
         * while afterwards.
         */
        /**
         * Two reasons to stand aside, judged on the same instant and
         * reported the same way: a window the operator typed in, and the
         * nightly quiet hours, when the volume behind a bar is too thin and
         * the spread too wide for the ticket to mean anything. The
         * operator's window wins the label where both apply, because that
         * is the one somebody chose.
         */
        const closesAt = row.bar_time + barSeconds;
        const freeze = frozenAt(freezes, closesAt) ?? quietAt(closesAt);
        if (freeze) {
          frozenRows.push({ row, freeze });
          if (freeze.quiet === true) quiet += 1;
          continue;
        }
        if (stillOpen.length > 0 || admitted.length > 0) {
          blocked.push(row);
          continue;
        }
        admitted.push(row);
      }
      if (blocked.length > 0) blockedByOpen += blocked.length;
      if (staleRows.length > 0) stale += staleRows.length;
      if (frozenRows.length > 0) frozen += frozenRows.length;

      /**
        * The ids the database actually took — not what the detector found.
        *
        * Every run re-detects the whole lookback window, so `admitted` is
        * full of signals that were already recorded hours ago. Only the
        * rows that genuinely inserted are new, and only those are announced.
        */
      const addedIds = await recordSignals(admitted, env);
      const added = addedIds.length;
      recorded += added;
      if (added > 0) {
        const isNew = new Set(addedIds);
        for (const row of admitted) {
          if (isNew.has(row.id)) events.push({ kind: 'signal', row });
        }
      }
      perPair[symbol] = {
        candles: candles.length,
        considered: rows.length,
        recorded: added,
        ...(blocked.length > 0 ? { blockedByOpen: blocked.length } : {}),
        ...(staleRows.length > 0 ? { stale: staleRows.length } : {}),
        ...(frozenRows.length > 0
          ? { frozen: frozenRows.map(({ row, freeze }) => `${row.symbol} @ ${freeze.from}-${freeze.to}${freeze.note ? ` (${freeze.note})` : ''}`) }
          : {}),
      };
    } catch (err) {
      errors.push(`${symbol}: ${err?.message || String(err)}`);
    }
  }

  /**
   * Send, then report how it went.
   *
   * Awaited, not fired and forgotten: the instance is frozen the moment the
   * handler returns, so an un-awaited send on Vercel is simply abandoned.
   * Each one is bounded by its own timeout and cannot throw, so the worst
   * case here is a few seconds added to a run that still succeeds.
   *
   * The result goes into the run summary because a notifier that quietly
   * stopped working is the same class of failure as a scanner that quietly
   * stopped running: invisible, and indistinguishable from a market with no
   * setups. `notified` appears in the run log and in the scan response.
   */
  const notified = await notify(events.map(telegramTextOf).filter(Boolean), env);
  /**
   * Web Push, after Telegram and bounded by its own deadline.
   *
   * Second because Telegram is the channel of record and must not wait behind
   * a push service having a bad day. Both are awaited - an un-awaited promise
   * on Vercel is abandoned the moment the handler returns - and neither can
   * throw, so the worst case is a run that reports a failed notifier and
   * still writes its summary.
   */
  const pushed = await pushAll(events, env);

  const summary = {
    ok: errors.length < symbols.length,
    timeframe: cfg.timeframe,
    scanned,
    recorded,
    resolved,
    /** Targets banked this run on trades that are still open. */
    advanced,
    armed,
    stale,
    /** Refused because the market is thin at the end of the New York day. */
    quiet,
    /** Refused because the operator froze that time. */
    frozen,
    entries,
    blockedByOpen,
    /** Echoed so a run log says which history it belongs to. */
    signalsFrom: cfg.signalsFrom,
    errors,
    // Which provider actually served the run, so a silent switch to the
    // metered one is visible in the run log rather than only in the bill.
    /** Which source actually served the candles, and what refused. */
    provider: providerState.used,
    providerOrder: cfg.providerOrder,
    parked: providerState.parked,
    // Kept so an existing dashboard or alert reading this field still sees
    // the same thing: why Yahoo was not usable, or null when it was fine.
    yahooParked: providerState.parked.yahoo ?? null,
    /** {sent, failed}. Both zero when no notifier is configured. */
    notified,
    /** {subscribers, sent, failed, pruned}. Zeroed when VAPID is unset. */
    pushed,
    detail: perPair,
  };
  await finishRun(runId, summary, env);
  // Last, and unable to fail the run: signals are recorded and announced, and
  // a backup for the website is never worth losing that over.
  try {
    await savePrices(prices, cfg.timeframe, env);
  } catch (err) {
    console.error(`price snapshot: ${err?.message || err}`);
  }
  return summary;
}
