/**
 * The whole scan loop, end to end, against a real PostgreSQL server.
 *
 *   stubbed Yahoo body ─▶ parseYahooChart ─▶ analyseIchimoku ─▶ ticketLevels
 *        ─▶ signalRow ─▶ recordSignals ─▶ [Postgres] ─▶ openTrades
 *        ─▶ resolveOpenTrade ─▶ closeTrade ─▶ finishRun
 *
 * The unit tests prove each piece. This proves they are wired to each other:
 * that the scanner writes rows Postgres accepts, that a second run does not
 * duplicate the first, and that a trade opened by one run is closed by a
 * later one when more candles arrive. Those are the failures that only show
 * up in production, because each part is individually fine.
 *
 * Yahoo is stubbed rather than called. The candles come from a checked-in
 * fixture, so the test is deterministic and does not depend on a live
 * unofficial endpoint — and the stub sits at the `fetch` boundary, so the
 * real URL building and the real parser both still run.
 *
 * Needs TEST_DATABASE_URL; skipped without it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { latestPrices, migrate, openTrades, putSetting, recentSignals, resetClient, setDriver } from './db.mjs';
import { createSchemaPool, pgDriver } from './pgTestHarness.mjs';
import { runScan } from './scanner.mjs';
import { quietAt } from './settings.mjs';

const URL_ = process.env.TEST_DATABASE_URL;
const run = URL_ ? describe : describe.skip;

/** The fixture, as rows of OHLC. */
const candles = readFileSync(new URL('../fixtures/market/EURUSD_1H.csv', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => {
    const [t, o, h, lo, c] = l.split(',').map(Number);
    return { time: t, open: o, high: h, low: lo, close: c };
  });

/**
 * Shape those rows the way Twelve Data's time_series returns them: newest
 * last, datetimes rather than epochs, numbers as strings.
 */
function tdBody(rows) {
  const pad = (n) => String(n).padStart(2, '0');
  return {
    values: rows.map((c) => {
      const d = new Date(c.time * 1000);
      return {
        datetime:
          `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
          `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
        open: String(c.open),
        high: String(c.high),
        low: String(c.low),
        close: String(c.close),
      };
    }),
  };
}

/** Shape those rows the way Yahoo would return them. */
function yahooBody(rows) {
  return {
    chart: {
      result: [
        {
          timestamp: rows.map((c) => c.time),
          indicators: {
            quote: [
              {
                open: rows.map((c) => c.open),
                high: rows.map((c) => c.high),
                low: rows.map((c) => c.low),
                close: rows.map((c) => c.close),
              },
            ],
          },
        },
      ],
    },
  };
}

run('runScan end to end', () => {
  let pool;
  let restoreDriver;
  let realFetch;
  /** Telegram messages the scanner sent during one test. */
  const sent = [];
  /** Moved by each test to decide how much history "Yahoo" has produced. */
  let window = { from: 0, to: 300 };

  const env = {
    DATABASE_URL: URL_,
    SCAN_TIMEFRAME: '1H', // the fixture is hourly
    SCAN_SYMBOLS: 'EUR/USD',
    SCAN_LOOKBACK_BARS: '400', // the fixture is history, so consider all of it
    /**
     * The live cutoff is the Monday the stored history restarts on, and
     * every fixture bar predates it — so leaving it on would make this suite
     * assert that a correctly-working scanner records nothing.
     *
     * Switching it off here is the point of it being switchable. What the
     * cutoff itself does is covered where it belongs: scanner.test.mjs for
     * the parsing, ichimokuSystem.test.ts for the detector refusing to open
     * a trade before it.
     */
    SCAN_SIGNALS_FROM: 'none',
    /**
     * Same reason as the cutoff above: every fixture bar is historical, and
     * the staleness cap would read all of them as too old to trade, so this
     * suite would assert that a working scanner records nothing.
     *
     * What the cap actually does is covered on its own below, with a `now`
     * anchored to the fixture instead of to the clock.
     */
    SCAN_MAX_SIGNAL_AGE_BARS: '100000',
    /**
     * These fixtures are historical and this suite runs on whatever day CI
     * happens to run. Without this, every test here fails every Saturday
     * and Sunday - which is a test suite that lies about the code twice a
     * week. The weekend skip is covered on its own below, with a `now` set
     * to a known weekend.
     */
    SCAN_WHEN_CLOSED: '1',
  };

  /** Which pairs the candle stub will answer for. See the stub below. */
  let served = ['EURUSD%3DX'];

  beforeAll(async () => {
    // Private schema: db.test.mjs runs in a parallel worker and truncates the
    // same table names.
    pool = await createSchemaPool(URL_, 'test_e2e');
    restoreDriver = setDriver(() => pgDriver(pool));
    /**
     * EVERY migration, read from disk in filename order — not a named one.
     *
     * This used to apply '0001_signals.sql' by name, and when 0002 retired
     * the EMA columns this test kept building the old table and failed with
     * `column "kumo" does not exist`. Reading the directory means a new
     * migration is exercised here the moment it is added, which is the only
     * way this test can keep being an end-to-end test of production's schema.
     */
    const dir = new URL('../db/migrations/', import.meta.url);
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((name) => ({ name, text: readFileSync(join(dir.pathname, name), 'utf8') }));
    expect(files.length, 'there must be migrations to apply').toBeGreaterThan(1);
    await migrate(files, env);
  });

  afterAll(async () => {
    if (restoreDriver) setDriver(restoreDriver);
    resetClient();
    await pool?.end();
  });

  beforeEach(async () => {
    // settings too: a row written by one test is operator state that would
    // otherwise decide what the next one scans.
    await pool.query('truncate signals, scanner_runs, settings, push_subs restart identity');
    sent.length = 0;
    served = ['EURUSD%3DX'];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      /**
       * Telegram shares this stub with Yahoo because the scanner uses one
       * global fetch. Routing on the host keeps the candle assertion below
       * meaningful: a notification must not be able to satisfy it.
       */
      if (String(url).startsWith('https://api.telegram.org/')) {
        sent.push(JSON.parse(init.body).text);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      /**
       * The real URL builder still ran; assert it asked for what we expect.
       * `served` is widened only by the test that needs a second pair on the
       * scan list — strict everywhere else, so a scan that quietly asked for
       * the wrong pair still fails here.
       */
      expect(served.some((want) => String(url).includes(want)), String(url)).toBe(true);
      return { ok: true, status: 200, json: async () => yahooBody(candles.slice(window.from, window.to)) };
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /**
   * Walk the window forward the way a live scanner sees the market: a bar
   * at a time, each run resolving what the last one opened before it may
   * open anything else.
   *
   * This replaced a single 300-bar scan. That scan recorded a heap of
   * signals in one go and the tests asserted it did — which was only ever
   * possible because the scanner would open SEVERAL trades on one pair from
   * one window. It cannot now, so a test that wants a history has to let
   * time pass, which is also a truer picture of what production does.
   */
  const walk = async (from, to, step = 20) => {
    let total = 0;
    for (let edge = from; edge <= to; edge += step) {
      window = { from: 0, to: edge };
      total += (await runScan({ env })).recorded;
    }
    return total;
  };

  it('keeps its candles as the website backup, overwriting the last copy', async () => {
    window = { from: 0, to: 300 };
    await runScan({ env });
    window = { from: 10, to: 310 };
    await runScan({ env });

    const [row, ...rest] = await latestPrices(['EUR/USD', 'USD/JPY'], {}, env);
    expect(rest).toEqual([]);
    expect(row.timeframe).toBe('1H');
    expect(row.candles).toHaveLength(300);
    const last = candles[309];
    expect(row.candles.at(-1)).toEqual([last.time, last.open, last.high, last.low, last.close]);
    expect(Math.abs(Date.now() - row.fetchedAt)).toBeLessThan(60_000);

    const [newest] = await latestPrices(['EUR/USD'], { bars: 1 }, env);
    expect(newest.candles).toEqual([row.candles.at(-1)]);
  });

  it('still succeeds when the backup cannot be written', async () => {
    window = { from: 0, to: 300 };
    await pool.query('alter table price_snapshots rename to price_snapshots_gone');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const summary = await runScan({ env });
      expect(summary.ok).toBe(true);
      expect(summary.scanned).toBe(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('price snapshot'));
    } finally {
      log.mockRestore();
      await pool.query('alter table price_snapshots_gone rename to price_snapshots');
    }
  });

  it('records signals, opens trades and logs the run', async () => {
    window = { from: 0, to: 300 };
    const out = await runScan({ env, now: Date.now() });

    expect(out.ok).toBe(true);
    expect(out.errors).toEqual([]);
    expect(out.scanned).toBe(1);
    /**
     * ONE. A scan may open at most one trade per pair, and only one pair is
     * scanned here. This used to be `greaterThan(2)` and passed because the
     * scanner wrote every signal in its window as a separate open trade -
     * the bug that put two NZD/USD positions on the board at once.
     */
    expect(out.recorded).toBe(1);

    // Let the market run so there is a history to check the shape of.
    await walk(320, 500);
    const rows = await recentSignals({ limit: 1000 }, env);
    expect(rows.length, 'walking forward must build a history').toBeGreaterThan(2);

    // Never more than one open trade on the pair, at any point.
    expect(rows.filter((r) => r.result === 'open').length).toBeLessThanOrEqual(1);
    /**
     * Every row carries a usable ticket AND the Ichimoku detail behind it. The
     * detail is checked here rather than only in the unit test because the
     * failure this catches is a schema one: a column the insert names but the
     * table does not have, or a value that arrives as null because the column
     * list and the record definition drifted apart.
     */
    /**
     * One strategy, and BOTH of its entries have to come through the whole
     * pipeline. Pinning only the pullback here would pass while the breakout
     * wrote nothing at all — which is a live possibility, since the breakout
     * is much the rarer of the two and its row carries two columns
     * (senkou_ahead_a/b) the pullback does not depend on.
     */
    expect(new Set(rows.map((r) => r.strategy))).toEqual(new Set(['ichimoku']));
    const byEntry = new Set(rows.map((r) => r.entry_type));
    expect([...byEntry].sort(), 'both entries should have recorded something').toEqual([
      'breakout',
      'pullback',
    ]);

    for (const r of rows) {
      expect(r.direction === 'LONG' || r.direction === 'SHORT').toBe(true);
      expect(Number(r.stop_pips)).toBeGreaterThan(0);
      /**
       * Entry is the signal bar's close, so every recorded signal is a
       * trade: 'nofill' cannot occur any more and must not appear. The list
       * is everything the exit engine can produce - break-even and the
       * three scaled targets included, which walking the window forward
       * actually reaches where a single scan never did.
       */
      expect(['open', 'tp', 'tp1', 'tp2', 'tp3', 'sl', 'be', 'expired']).toContain(r.result);

      expect(r.kumo === 'above' || r.kumo === 'below').toBe(true);
      expect(r.direction).toBe(r.kumo === 'above' ? 'LONG' : 'SHORT');
      expect(Number(r.kijun)).toBeGreaterThan(0);
      expect(Number(r.senkou_a)).toBeGreaterThan(0);
      expect(Number(r.senkou_b)).toBeGreaterThan(0);
      expect(Number(r.range_pips)).toBeGreaterThan(0);
      expect(Number(r.score)).toBeGreaterThanOrEqual(1);
      expect(Number(r.score)).toBeLessThanOrEqual(Number(r.checks_total));
      // The conditions arrive as the detector stated them, not as columns.
      expect(Array.isArray(r.checks)).toBe(true);
      expect(r.checks.length).toBe(Number(r.checks_total));
      for (const c of r.checks) {
        expect(typeof c.label).toBe('string');
        expect(typeof c.required).toBe('boolean');
      }
      // Every required check passed, or the signal would not exist.
      for (const c of r.checks) if (c.required) expect(c.pass).toBe(true);

      /**
       * The stop sits beyond the structure the entry is based on, which is
       * the one thing about this strategy that cannot be checked from the
       * indicator columns alone — a breakout needs the cloud edge, a pullback
       * needs Kijun, and getting them the wrong way round would still produce
       * a plausible-looking row.
       */
      const far = r.kumo === 'above'
        ? Math.min(Number(r.senkou_a), Number(r.senkou_b))
        : Math.max(Number(r.senkou_a), Number(r.senkou_b));
      const level = r.entry_type === 'pullback' ? Number(r.kijun) : far;
      if (r.direction === 'LONG') expect(Number(r.stop_loss)).toBeLessThan(level);
      else expect(Number(r.stop_loss)).toBeGreaterThan(level);

      if (r.entry_type === 'breakout') {
        expect(Number(r.senkou_ahead_a)).toBeGreaterThan(0);
        expect(Number(r.senkou_ahead_b)).toBeGreaterThan(0);
      }
    }

    const [logged] = await pool
      .query('select * from scanner_runs order by id asc limit 1')
      .then((r) => r.rows);
    expect(logged.ok).toBe(true);
    expect(logged.recorded).toBe(out.recorded);
    expect(logged.finished_at).toBeTruthy();
  });

  it('writes nothing new when the same window is scanned again', async () => {
    window = { from: 0, to: 300 };
    const first = await runScan({ env });
    const second = await runScan({ env });

    expect(first.recorded).toBe(1);
    expect(second.recorded).toBe(0);
    expect((await recentSignals({ limit: 1000 }, env)).length).toBe(first.recorded);
  });

  /**
   * The point of the whole design: a trade opened on one run is closed by a
   * later one, once the market has produced the bars that decide it.
   */
  it('closes trades on a later run, once more candles exist', async () => {
    window = { from: 0, to: 300 };
    await runScan({ env });
    const openAfterFirst = (await recentSignals({ limit: 1000 }, env)).filter((r) => r.result === 'open');
    expect(openAfterFirst.length, 'the first window must leave trades running').toBeGreaterThan(0);

    /**
     * The market moves on - a step at a time, not 200 bars in one jump.
     *
     * A single leap to bar 500 pushes the trade's entry bar outside the 300
     * candles a scan fetches, and the resolver can only answer 'expired'
     * for a trade it can no longer see. That resolves it, which is why a
     * bare `resolved > 0` passed while nothing had actually been decided by
     * price. Walking forward is both the real behaviour and the only way
     * this test means what it says.
     */
    let resolved = 0;
    for (let edge = 320; edge <= 500; edge += 20) {
      window = { from: 0, to: edge };
      resolved += (await runScan({ env })).resolved;
    }
    expect(resolved, 'later candles must resolve earlier trades').toBeGreaterThan(0);

    const rows = await recentSignals({ limit: 1000 }, env);
    /**
     * Every outcome that means "finished with a measured result". This read
     * `'tp' || 'sl'` and silently matched nothing once scaling out replaced
     * the single target with tp1..tp3 - so it asserted over an empty list
     * and passed for years on the strength of trades it never looked at.
     */
    const closed = rows.filter((r) => ['tp', 'tp1', 'tp2', 'tp3', 'sl', 'be'].includes(r.result));
    expect(closed.length, 'price must have decided at least one trade').toBeGreaterThan(0);
    // And none of them expired unseen, which would mean the walk was too
    // coarse and this test had gone back to proving nothing.
    expect(rows.filter((r) => r.result === 'expired').length).toBe(0);

    for (const c of closed) {
      expect(c.result_pips).not.toBeNull();
      expect(c.exit_at).not.toBeNull();
      expect(Number(c.bars_held)).toBeGreaterThanOrEqual(0);
      // A take profit must gain and a stop must lose: a sign error here would
      // make a losing strategy read as a winning one.
      if (c.result.startsWith('tp')) expect(Number(c.result_pips), c.id).toBeGreaterThan(0);
      if (c.result === 'sl') expect(Number(c.result_pips), c.id).toBeLessThan(0);
    }
  });

  it('survives a provider failure without writing a half-finished run', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 429, json: async () => ({}) });
    const out = await runScan({ env: { ...env, TWELVEDATA_API_KEY_1: '' } });

    expect(out.recorded).toBe(0);
    expect(out.errors.join(' ')).toContain('429');
    expect(out.ok).toBe(false); // every pair failed
    expect((await recentSignals({ limit: 10 }, env)).length).toBe(0);

    const [logged] = await pool.query('select * from scanner_runs order by id desc limit 1').then((r) => r.rows);
    expect(logged.ok).toBe(false);
    expect(logged.errors.length).toBeGreaterThan(0);
  });

  /**
   * The failure that ran in production for four days: Yahoo's chart endpoint
   * rate-limits datacentre IPs, so every scan returned "Yahoo 429" seven
   * times and recorded nothing. Yahoo stays first because it is free; Twelve
   * Data has to catch what it refuses.
   */
  describe('when Yahoo refuses', () => {
    const withKey = { ...env, TWELVEDATA_API_KEY_1: 'test-key', TWELVEDATA_REST_URL: 'https://td.test' };

    it('falls back to Twelve Data and still records signals', async () => {
      const seen = { yahoo: 0, td: 0 };
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('finance/chart')) {
          seen.yahoo++;
          return { ok: false, status: 429, json: async () => ({}) };
        }
        seen.td++;
        expect(u).toContain('apikey=test-key');
        expect(u).toContain('interval=1h');
        return { ok: true, status: 200, json: async () => tdBody(candles.slice(0, 300)) };
      };

      /**
       * Twelve Data leads now, so a 429 from Yahoo should never even be
       * seen: the scan is served before Yahoo is asked at all. Forcing the
       * old order proves the fallback still works in the direction it is
       * configured, which is the thing worth testing.
       */
      const out = await runScan({ env: { ...withKey, SCAN_PROVIDER_ORDER: 'yahoo,twelvedata' } });
      expect(out.ok).toBe(true);
      expect(out.errors).toEqual([]);
      expect(out.recorded).toBeGreaterThan(0);
      expect(out.provider).toBe('twelvedata');
      expect(out.yahooParked).toMatch(/429/);

      // Yahoo is asked ONCE for the whole run, not once per pair: leaning on
      // an endpoint that is already rate-limiting is how a soft limit becomes
      // a hard one.
      expect(seen.yahoo).toBe(1);
      expect(seen.td).toBe(1); // one pair in SCAN_SYMBOLS
    });

    /**
     * THE ORDER AS IT ACTUALLY SHIPS.
     *
     * Yahoo has answered 429 to every request from this host for days, so
     * asking it first bought nothing and cost a failed round trip per pair.
     * With Twelve Data leading it must not be touched at all.
     */
    it('serves the scan from Twelve Data without touching Yahoo', async () => {
      const seen = { yahoo: 0, td: 0 };
      globalThis.fetch = async (url) => {
        if (String(url).includes('finance/chart')) {
          seen.yahoo++;
          return { ok: false, status: 429, json: async () => ({}) };
        }
        seen.td++;
        return { ok: true, status: 200, json: async () => tdBody(candles.slice(0, 300)) };
      };

      const out = await runScan({ env: withKey });
      expect(out.provider).toBe('twelvedata');
      expect(out.recorded).toBeGreaterThan(0);
      expect(seen.td).toBe(1);
      expect(seen.yahoo, 'Yahoo must not be asked when Twelve Data answers').toBe(0);
      expect(out.yahooParked).toBeNull();
    });

    /**
     * And the other way: every key dead, Yahoo catches it. Twelve Data
     * tries each key in turn, so without parking this would cost six
     * attempts per pair for every pair.
     */
    it('falls through to Yahoo when every Twelve Data key is refused', async () => {
      const seen = { yahoo: 0, td: 0 };
      const realStub = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('finance/chart')) {
          seen.yahoo++;
          return realStub(url, init);
        }
        seen.td++;
        return { ok: false, status: 429, json: async () => ({}) };
      };

      const out = await runScan({
        env: { ...env, TWELVEDATA_API_KEY_1: 'k1', TWELVEDATA_API_KEY_2: 'k2' },
      });
      expect(out.provider).toBe('yahoo');
      expect(out.recorded).toBeGreaterThan(0);
      expect(out.parked.twelvedata).toMatch(/429/);
      // Both keys tried once, then parked for the run.
      expect(seen.td).toBe(2);
      expect(seen.yahoo).toBe(1);
    });

    it('tries the next pooled key when the first one is rejected', async () => {
      const keys = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('finance/chart')) return { ok: false, status: 429, json: async () => ({}) };
        const key = new URL(u).searchParams.get('apikey');
        keys.push(key);
        // Twelve Data reports this INSIDE the body, with HTTP 200.
        if (key === 'dead') return { ok: true, status: 200, json: async () => ({ status: 'error', code: 429, message: 'run out of credits' }) };
        return { ok: true, status: 200, json: async () => tdBody(candles.slice(0, 300)) };
      };

      const out = await runScan({
        env: { ...withKey, TWELVEDATA_API_KEY_1: 'dead', TWELVEDATA_API_KEY_2: 'alive' },
      });
      expect(keys).toEqual(['dead', 'alive']);
      expect(out.recorded).toBeGreaterThan(0);
    });

    it('reports both providers when the fallback fails too', async () => {
      globalThis.fetch = async (url) =>
        String(url).includes('finance/chart')
          ? { ok: false, status: 429, json: async () => ({}) }
          : { ok: false, status: 500, json: async () => ({}) };

      const out = await runScan({ env: withKey });
      expect(out.ok).toBe(false);
      // Naming only the fallback would hide that Yahoo went first.
      expect(out.errors.join(' ')).toMatch(/Twelve Data 500/);
      expect(out.errors.join(' ')).toMatch(/Yahoo 429/);
    });

    it('says so plainly when there is no fallback key configured', async () => {
      globalThis.fetch = async () => ({ ok: false, status: 429, json: async () => ({}) });
      const out = await runScan({ env: { ...env, TWELVEDATA_API_KEY_1: '' } });
      expect(out.errors.join(' ')).toMatch(/no Twelve Data API key configured/);
    });
  });

  it('stays on Yahoo, and spends no credit, when it is put first and works', async () => {
    window = { from: 0, to: 300 };
    let td = 0;
    const realStub = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (!String(url).includes('finance/chart')) td++;
      return realStub(url);
    };
    const out = await runScan({
      env: { ...env, TWELVEDATA_API_KEY_1: 'test-key', SCAN_PROVIDER_ORDER: 'yahoo,twelvedata' },
    });
    expect(out.provider).toBe('yahoo');
    expect(out.yahooParked).toBeNull();
    expect(td, 'Twelve Data must not be touched when Yahoo answers').toBe(0);
  });

  /**
   * THE PROPERTY THE WHOLE NOTIFIER DESIGN EXISTS FOR.
   *
   * Every run re-reads the last SCAN_LOOKBACK_BARS closed bars and
   * re-detects every signal in that window, so the detector's output is
   * NOT "what is new" — on a second run over the same candles it is
   * identical to the first. A notifier hung off the detector would
   * re-announce the lot, which on a 48-bar lookback means re-sending up to
   * a day of stale entries every single scan.
   *
   * The announcement is therefore driven by the ids the database actually
   * inserted. This asserts the consequence end to end, against a real
   * Postgres: scan, scan again over the same window, and the second run
   * must say nothing at all.
   */
  it('announces each signal once, however many times its bar is re-scanned', async () => {
    window = { from: 0, to: 300 };
    const notifyEnv = { ...env, TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '42' };

    const first = await runScan({ env: notifyEnv, now: Date.now() });
    // One per pair per scan is the rule; what matters here is that the
    // message count tracks the rows that genuinely went in.
    expect(first.recorded).toBe(1);
    expect(first.notified).toEqual({ enabled: true, sent: first.recorded, failed: 0 });
    expect(sent).toHaveLength(first.recorded);
    // 'Stop loss:' is the entry message's own line - the break-even,
    // target and closure messages all say something else, so it identifies
    // an entry without depending on a banner the template no longer has.
    expect(sent[0]).toContain('Stop loss:');

    sent.length = 0;
    const second = await runScan({ env: notifyEnv, now: Date.now() });

    // Same candles, same detections, nothing new in the database.
    expect(second.recorded).toBe(0);

    /**
     * The second run is not silent, and should not be: the trades the first
     * run opened are resolved by these same candles, and a closure is a new
     * event worth hearing about. What must NOT appear is a second entry
     * announcement — that is the re-announcement this design prevents.
     *
     * An entry message is the only one with a 'Stop loss:' line;
     * resolutions carry 'Closed at'. Splitting on that is what makes this
     * assertion about re-announcement rather than about volume.
     */
    const entriesAgain = sent.filter((m) => m.includes('Stop loss:'));
    expect(entriesAgain).toEqual([]);
    // Everything it DOES say is about a trade moving on: a closure, or a
    // target banked on one still running. Neither re-announces an entry.
    expect(
      sent.every(
        (m) => m.includes('TRADE CLOSED') || m.includes('TRADE EXPIRED') || m.includes('TARGET HIT'),
      ),
    ).toBe(true);
  });

  it('runs the scan normally when no notifier is configured', async () => {
    window = { from: 0, to: 300 };
    const out = await runScan({ env, now: Date.now() });
    expect(out.recorded).toBe(1);
    expect(out.notified).toEqual({ enabled: false, sent: 0, failed: 0 });
    expect(sent).toEqual([]);
  });

  it('records the signals even when every notification fails', async () => {
    // A dead Telegram must cost the scan nothing. The row is the product;
    // the message is a courtesy.
    window = { from: 0, to: 300 };
    const stub = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://api.telegram.org/')) throw new Error('ENOTFOUND');
      return stub(url, init);
    };

    const out = await runScan({
      env: { ...env, TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '42' },
      now: Date.now(),
    });

    expect(out.ok).toBe(true);
    expect(out.errors).toEqual([]);
    expect(out.recorded).toBe(1);
    // Not silent about it: a notifier that stopped working is visible in
    // the run log rather than looking like a market with no setups.
    expect(out.notified.failed).toBe(out.recorded);
    expect(out.notified.sent).toBe(0);
    expect(await recentSignals({ limit: 1000 }, env)).toHaveLength(out.recorded);
  });

  /**
   * A TARGET BANKED MID-TRADE IS NEWS ONCE, NOT EVERY FIFTEEN MINUTES.
   *
   * The resolver replays every open trade from its entry bar on each run,
   * so it reports the same banked targets on every scan until the trade
   * closes. Before this, that progress was thrown away entirely: a trade
   * two thirds out and running for its last target stored `targets_hit`
   * null, the card said "no target yet", and nothing was ever sent.
   *
   * Storing it naively would swap one bug for a louder one — the same
   * "TP2 banked" on repeat. So the database decides: advanceTrade writes
   * only when the trade has gone further than the row has ever been, and
   * only a write is announced.
   *
   * The partial state is CONSTRUCTED from the fixture's own prices rather
   * than hoped for. A first attempt at this test just scanned a wider
   * window and asserted "if anything advanced…", which passed while
   * advancing nothing — a test that asserts nothing passes every time.
   */
  it('announces a banked target once, and stores it on the open row', async () => {
    window = { from: 0, to: 300 };
    const notifyEnv = { ...env, TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '42' };
    await runScan({ env: notifyEnv, now: Date.now() });

    const [trade] = await openTrades(env);
    expect(trade, 'the fixture must leave a trade open to advance').toBeTruthy();

    // Place this trade's levels against what the window ACTUALLY did, so
    // exactly two targets are reached and neither the stop nor the third is.
    const entryIdx = candles.findIndex((c) => c.time === Number(trade.bar_time));
    const after = candles.slice(entryIdx + 1, 300);
    expect(after.length, 'the trade must have bars after its entry').toBeGreaterThan(5);

    const long = trade.direction === 'LONG';
    const entry = Number(trade.entry);
    const best = long ? Math.max(...after.map((c) => c.high)) : Math.min(...after.map((c) => c.low));
    const worst = long ? Math.min(...after.map((c) => c.low)) : Math.max(...after.map((c) => c.high));
    const reach = best - entry; // signed: positive for a long, negative for a short
    expect(Math.abs(reach), 'the window must move in the trade\'s favour').toBeGreaterThan(0);

    const far = Math.abs(reach) * 2;
    const targets = [entry + reach * 0.3, entry + reach * 0.6, long ? best + far : best - far];
    const stop = long ? worst - far : worst + far;

    /**
     * break_even is cleared: with it set, the stop follows price up and the
     * last third gets taken out at break-even, closing the trade — which is
     * a different outcome from the one under test.
     */
    await pool.query(
      `update signals set targets = $1::jsonb, take_profit = $2, stop_loss = $3,
                          break_even = null, break_even_stop = null
        where id = $4`,
      [JSON.stringify(targets), targets[2], stop, trade.id],
    );

    sent.length = 0;
    const second = await runScan({ env: notifyEnv, now: Date.now() });

    // Two targets banked, trade still running.
    expect(second.advanced).toBeGreaterThan(0);
    // Match on the message HEADER, which is stable across wording changes.
    const banked = sent.filter((m) => m.includes('TARGET HIT'));
    expect(banked.length).toBe(second.advanced);
    expect(banked.some((m) => m.includes(trade.symbol) && m.includes('TP2 banked'))).toBe(true);

    // Stored on the OPEN row, which is what the card and the history read.
    const stillOpen = (await openTrades(env)).find((t) => t.id === trade.id);
    expect(stillOpen, 'the trade must still be open').toBeTruthy();
    expect(Number(stillOpen.targets_hit)).toBe(2);

    // Scan again over the same window: nothing has gone further, so nothing
    // is news. This is the assertion that stops the fifteen-minute repeat.
    sent.length = 0;
    const third = await runScan({ env: notifyEnv, now: Date.now() });
    expect(third.advanced).toBe(0);
    expect(sent.filter((m) => m.includes('TARGET HIT'))).toEqual([]);
  });

  /**
   * SWITCHING AN ENTRY OFF.
   *
   * One strategy, two entries, and they can be traded apart - the breakout
   * made +8.8R over the first 59 closed trades while the pullback lost
   * 7.8R, which is a difference worth being able to test rather than argue
   * about.
   */
  /**
   * Freeze windows the operator sets by hand against the day's calendar.
   *
   * What matters is that the window is judged on the BAR, not the clock: a
   * signal belongs to the moment its bar closed, so a late scan must still
   * refuse a bar that closed inside the window.
   */
  describe('freeze windows', () => {
    /** Run the whole fixture and report what was recorded. */
    const scanAll = async () => {
      window = { from: 0, to: 300 };
      const out = await runScan({ env });
      const rows = await recentSignals({ limit: 500 }, env);
      return { out, rows };
    };

    const dayOf = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
    const timeOf = (sec) => new Date(sec * 1000).toISOString().slice(11, 16);

    it('records normally with no windows set', async () => {
      const { rows } = await scanAll();
      expect(rows.length, 'the fixture must produce something to freeze').toBeGreaterThan(0);
    });

    it('refuses a signal whose bar closed inside a window', async () => {
      // First find out what it records when nothing is frozen...
      const before = (await scanAll()).rows;
      expect(before.length).toBeGreaterThan(0);
      const victim = before[0];
      await pool.query('truncate signals, scanner_runs restart identity');

      // ...then freeze the hour that signal's bar CLOSED in, and rerun.
      const closedAt = Number(victim.bar_time) + 3600; // the fixture is hourly
      await putSetting(
        'freezes',
        [{ day: dayOf(closedAt), from: timeOf(closedAt - 900), to: timeOf(closedAt + 900), note: 'test' }],
        env,
      );
      const { out, rows } = await scanAll();

      expect(rows.map((r) => r.id)).not.toContain(victim.id);
      // `frozen` counts every row a time window refused; `quiet` is the
      // subset the automatic one took. The difference is the operator's.
      expect(out.frozen - out.quiet, 'the run must count what the window froze').toBeGreaterThan(0);
    });

    it('leaves signals outside the window alone', async () => {
      const before = (await scanAll()).rows;
      const victim = before[0];
      await pool.query('truncate signals, scanner_runs restart identity');

      // A window on a DIFFERENT day must not touch it — this is the whole
      // reason a window carries a date.
      const closedAt = Number(victim.bar_time) + 3600;
      await putSetting(
        'freezes',
        [{ day: dayOf(closedAt + 86_400), from: timeOf(closedAt - 900), to: timeOf(closedAt + 900) }],
        env,
      );
      const { out, rows } = await scanAll();

      expect(rows.map((r) => r.id)).toContain(victim.id);
      expect(out.frozen - out.quiet, 'no operator window applied').toBe(0);
    });

    it('reports no operator freeze when no window is set', async () => {
      const { out } = await scanAll();
      expect(out.frozen - out.quiet).toBe(0);
    });

    /**
     * THE NIGHTLY ROLLOVER.
     *
     * Same gate, but nobody types it in: the hour from 17:00 New York is
     * refused every day because the spread is too wide there for the
     * published ticket to be a price anyone could get. It rides the freeze
     * machinery, so what is worth asserting end to end is that the scanner
     * really consults it and counts it apart from an operator's window.
     */
    it('counts the quiet hours separately from an operator freeze', async () => {
      const { out } = await scanAll();
      expect(out, 'the run summary must report the quiet hours').toHaveProperty('quiet');
      // The fixture's first 300 bars do cross the quiet window, so this is
      // not vacuous: the count is real and all of it is the automatic one.
      expect(out.quiet).toBeGreaterThan(0);
      expect(out.frozen).toBe(out.quiet);
    });

    it('refuses a bar that closed in the quiet hours, with no window set', async () => {
      /**
       * The fixture produces 194 signals. This one closes at 22:00 UTC on
       * 2026-02-13, which is 17:00 in New York — inside the last three
       * hours of the New York day. Named rather than searched for, so the
       * test fails loudly if the fixture or the detector changes under it.
       */
      const QUIET_BAR = Date.parse('2026-02-13T21:00:00Z') / 1000;
      expect(quietAt(QUIET_BAR + 3600), 'the chosen bar must be in the window').not.toBeNull();

      await pool.query('truncate signals, scanner_runs restart identity');
      window = { from: 0, to: 1230 };
      const out = await runScan({ env });
      const rows = await recentSignals({ limit: 500 }, env);

      expect(out.quiet, 'the run must count what the quiet hours refused').toBeGreaterThan(0);
      expect(rows.length, 'other signals must still get through').toBeGreaterThan(0);
      expect(rows.map((r) => Number(r.bar_time))).not.toContain(QUIET_BAR);
      // And nothing else slipped past it either.
      const slipped = rows.filter((r) => quietAt(Number(r.bar_time) + 3600) !== null);
      expect(slipped.map((r) => r.id), 'recorded inside the quiet hours').toEqual([]);
    });
  });

  describe('entry switches', () => {
    const only = async (entries) => {
      await putSetting('entries', entries, env);
      window = { from: 0, to: 300 };
      // Walk forward so both entries get a chance to fire over the window.
      for (let edge = 300; edge <= 460; edge += 20) {
        window = { from: 0, to: edge };
        await runScan({ env });
      }
      return (await recentSignals({ limit: 500 }, env)).map((r) => r.entry_type);
    };

    it('records both when both are on', async () => {
      const types = await only({ breakout: true, pullback: true });
      expect(new Set(types)).toEqual(new Set(['breakout', 'pullback']));
    });

    it('records no pullbacks when the pullback is off', async () => {
      const types = await only({ breakout: true, pullback: false });
      expect(types.length, 'the breakout must still trade').toBeGreaterThan(0);
      expect(types).not.toContain('pullback');
    });

    it('records no breakouts when the breakout is off', async () => {
      const types = await only({ breakout: false, pullback: true });
      expect(types.length, 'the pullback must still trade').toBeGreaterThan(0);
      expect(types).not.toContain('breakout');
    });

    /**
     * THE ONE THE IMPLEMENTATION TURNS ON.
     *
     * A disabled breakout that still ARMED would sit in `pending` and stop
     * a pullback arming underneath it, so switching the breakout off would
     * quietly suppress both. Filtering the detector's output instead of
     * gating it would do exactly that, and the experiment would measure
     * nothing.
     */
    it('lets the pullback trade MORE when the breakout is off, not less', async () => {
      const both = (await only({ breakout: true, pullback: true })).filter((t) => t === 'pullback').length;
      await pool.query('truncate signals, scanner_runs, push_subs restart identity');
      const alone = (await only({ breakout: false, pullback: true })).filter((t) => t === 'pullback').length;
      expect(alone).toBeGreaterThanOrEqual(both);
    });

    it('reports which entries the run used', async () => {
      await putSetting('entries', { breakout: true, pullback: false }, env);
      window = { from: 0, to: 300 };
      expect((await runScan({ env })).entries).toEqual({ breakout: true, pullback: false });
    });

    it('runs both when nothing has ever been written', async () => {
      window = { from: 0, to: 300 };
      expect((await runScan({ env })).entries).toEqual({ breakout: true, pullback: true });
    });
  });

  /**
   * THE WEEKEND.
   *
   * Forex runs Sunday 22:00 UTC to Friday 22:00 UTC. Scanning across the
   * closed market re-fetched Friday's candles every five minutes for two
   * days and spent Twelve Data credits doing it - roughly 570 calls a
   * weekend, against a daily ceiling that is already the binding
   * constraint.
   */
  describe('while the market is closed', () => {
    // 2026-12-05 is a Saturday; 2026-12-06 22:30Z is after the Sunday open.
    const saturday = Date.parse('2026-12-05T12:00:00Z');
    const fridayLate = Date.parse('2026-12-04T22:30:00Z');
    const sundayOpen = Date.parse('2026-12-06T22:30:00Z');
    const live = { ...env, SCAN_WHEN_CLOSED: '0' };

    it('does nothing at all on a Saturday, and asks no provider', async () => {
      window = { from: 0, to: 300 };
      let calls = 0;
      const stub = globalThis.fetch;
      globalThis.fetch = async (u, i) => {
        calls++;
        return stub(u, i);
      };

      const out = await runScan({ env: live, now: saturday });
      expect(out.ok).toBe(true);
      expect(out.skipped).toBe('market closed');
      expect(out.scanned).toBe(0);
      expect(calls, 'no provider may be touched while the market is shut').toBe(0);
      expect(await openTrades(env)).toHaveLength(0);
    });

    /**
     * And no run row either. A heartbeat every five minutes for 48 hours
     * is 576 rows of "closed", and the dashboard reads the same market
     * hours so it does not need them.
     */
    it('writes no run row, so the weekend does not fill the log', async () => {
      await runScan({ env: live, now: saturday });
      const { rows } = await pool.query('select count(*)::int as n from scanner_runs');
      expect(rows[0].n).toBe(0);
    });

    it('is already shut on Friday evening, after the close', async () => {
      expect((await runScan({ env: live, now: fridayLate })).skipped).toBe('market closed');
    });

    it('runs again once Sunday evening opens', async () => {
      window = { from: 0, to: 300 };
      const out = await runScan({ env: live, now: sundayOpen });
      expect(out.skipped).toBeUndefined();
      expect(out.scanned).toBe(1);
    });

    it('can be forced, for a catch-up after an outage over a close', async () => {
      window = { from: 0, to: 300 };
      const out = await runScan({ env: { ...env, SCAN_WHEN_CLOSED: '1' }, now: saturday });
      expect(out.skipped).toBeUndefined();
      expect(out.scanned).toBe(1);
    });
  });

  /**
   * TWO OPEN TRADES ON ONE PAIR. THE BUG THIS SUITE DID NOT CATCH.
   *
   * NZD/USD ended up with two open positions whose bars were six hours
   * apart and whose detected_at was identical: one scan recorded both. The
   * gate compared each candidate against trades the DATABASE already held
   * and nothing else, so when a 24-hour lookback found two signals for a
   * pair with nothing open, neither blocked the other.
   *
   * It needed a quiet pair and a scan gap to show, which is why it survived
   * so long - and why the fixture, which produces twelve signals in one
   * window, is a far harsher test of it than production ever was.
   */
  describe('one open trade per pair', () => {
    it('records one signal from a window full of them, not all of them', async () => {
      window = { from: 0, to: 300 };
      const out = await runScan({ env });

      // The detector genuinely found several; only one was admitted.
      expect(out.detail['EUR/USD'].considered).toBeGreaterThan(2);
      expect(out.recorded).toBe(1);
      /**
       * Every row the detector considered is accounted for exactly once:
       * one admitted, some refused by the quiet hours (which are checked
       * BEFORE the one-per-pair rule, so they never reach it), the rest
       * blocked behind the open trade. Asserted as a sum rather than as a
       * bare number so it stays honest when the gates change.
       */
      expect(out.recorded + out.quiet + out.stale + out.blockedByOpen).toBe(
        out.detail['EUR/USD'].considered,
      );
      expect(out.blockedByOpen).toBeGreaterThan(0);

      const open = await openTrades(env);
      expect(open).toHaveLength(1);
    });

    it('admits the EARLIEST of them, which is the one that would have been taken', async () => {
      window = { from: 0, to: 300 };
      await runScan({ env });
      const [taken] = await openTrades(env);

      // Every other signal the detector found is later than the one taken.
      const second = await runScan({ env });
      expect(second.recorded).toBe(0);
      expect(Number(taken.bar_time)).toBeLessThan(candles[299].time);
    });

    it('never holds more than one at a time, however the market moves', async () => {
      /**
       * Asserted ACROSS the walk, not at the end. The first draft checked
       * that the same trade was still open forty bars later, which is not
       * the rule and was not even true - price had closed it and the pair
       * was free again, exactly as it should be. What must never happen is
       * two at once.
       */
      for (let edge = 300; edge <= 460; edge += 20) {
        window = { from: 0, to: edge };
        await runScan({ env });
        const open = await openTrades(env);
        expect(open.length, `two open trades after scanning to bar ${edge}`).toBeLessThanOrEqual(1);
      }
      // And the walk has to have actually traded, or this proves nothing.
      expect((await recentSignals({ limit: 100 }, env)).length).toBeGreaterThan(1);
    });
  });

  /**
   * SIGNALS TOO OLD TO TRADE ARE NOT ANNOUNCED AS NEW.
   *
   * The same NZD/USD run posted entries whose bars had closed seventeen and
   * twenty-three hours earlier. The lookback exists to catch up after a gap
   * in scanning, which is right for history and wrong for trading: nobody
   * can take yesterday's entry, and the EA's slip rule refuses it anyway.
   */
  describe('stale signals', () => {
    /** `now` far past the fixture, so every bar in it is ancient. */
    const longAfter = (candles[299].time + 40 * 3600) * 1000;

    it('opens nothing from bars older than the age limit', async () => {
      window = { from: 0, to: 300 };
      const out = await runScan({ env: { ...env, SCAN_MAX_SIGNAL_AGE_BARS: '2' }, now: longAfter });

      expect(out.recorded).toBe(0);
      expect(out.stale).toBeGreaterThan(0);
      expect(await openTrades(env)).toHaveLength(0);
      expect(sent, 'and nothing was announced to the group').toEqual([]);
    });

    it('takes the same signal when the limit is wide enough', async () => {
      /**
       * The same window and the same clock, with only the limit changed -
       * so the difference is the limit and nothing else. Anchoring to a
       * particular fixture bar instead would depend on which bar the
       * detector happens to fire on, which is not what is under test.
       */
      window = { from: 0, to: 300 };
      const out = await runScan({ env: { ...env, SCAN_MAX_SIGNAL_AGE_BARS: '100000' }, now: longAfter });
      expect(out.recorded).toBe(1);
      expect(out.stale).toBe(0);
    });
  });

  /**
   * A PAIR THAT IS DROPPED MUST NOT STRAND ITS OPEN TRADE.
   *
   * USD/CAD was taken out of config/pairs.ts on 2026-12-03 while it held an
   * open position. Nothing in the scanner would have told anyone if that
   * position had then been abandoned: it simply stops being scanned, and a
   * row left at 'open' for ever is invisible until someone looks.
   *
   * The mechanism exists — the resolve pass walks every symbol that holds
   * an open trade, not just the ones on the scan list — but it had no test,
   * which is the same as not being able to rely on it.
   */
  describe('when a pair is dropped from the scan list', () => {
    it('still resolves the trade it left open, and records nothing new for it', async () => {
      window = { from: 0, to: 220 };
      await runScan({ env, now: Date.now() });
      const open = await openTrades(env);
      expect(open.length, 'the fixture must leave trades open').toBeGreaterThan(0);
      const trade = open[0];
      expect(trade.symbol).toBe('EUR/USD');

      /**
       * Put this trade's targets inside what the wider window actually
       * reaches, so it MUST resolve. Otherwise the test could pass by the
       * window simply not deciding anything — which is the failure it is
       * meant to catch, wearing a pass.
       */
      const entryIdx = candles.findIndex((c) => c.time === Number(trade.bar_time));
      const after = candles.slice(entryIdx + 1, 300);
      const long = trade.direction === 'LONG';
      const entry = Number(trade.entry);
      const best = long ? Math.max(...after.map((c) => c.high)) : Math.min(...after.map((c) => c.low));
      const worst = long ? Math.min(...after.map((c) => c.low)) : Math.max(...after.map((c) => c.high));
      const reach = best - entry;
      expect(Math.abs(reach), "the window must move in the trade's favour").toBeGreaterThan(0);
      const far = Math.abs(reach) * 3;

      await pool.query(
        `update signals set targets = $1::jsonb, take_profit = $2, stop_loss = $3,
                            break_even = null, break_even_stop = null
          where id = $4`,
        [
          JSON.stringify([entry + reach * 0.3, entry + reach * 0.6, entry + reach * 0.9]),
          entry + reach * 0.9,
          long ? worst - far : worst + far,
          trade.id,
        ],
      );

      const before = (await recentSignals({}, env)).filter((r) => r.symbol === 'EUR/USD').length;

      /**
       * Now EUR/USD is gone from the scan list entirely — exactly what
       * dropping a pair from PAIRS does — while its positions are open.
       * GBP/USD takes its place, and the stub is widened to answer for it.
       */
      served = ['EURUSD%3DX', 'GBPUSD%3DX'];
      window = { from: 0, to: 300 };
      const out = await runScan({ env: { ...env, SCAN_SYMBOLS: 'GBP/USD' }, now: Date.now() });

      // Looked at and decided, although nobody is scanning it any more.
      expect(out.resolved, 'a delisted pair with an open trade must still be resolved').toBeGreaterThan(0);
      const settled = (await recentSignals({}, env)).find((r) => r.id === trade.id);
      expect(settled.result, 'the trade whose targets were reached must be closed').not.toBe('open');

      // And nothing NEW was written for it: it is not being traded any more.
      const now = (await recentSignals({}, env)).filter((r) => r.symbol === 'EUR/USD').length;
      expect(now, 'a delisted pair must not get new signals').toBe(before);
    });
  });

  /**
   * The break-even announcement, end to end.
   *
   * The replay reports the move on every scan from the moment it happens
   * until the trade closes, so the only thing standing between the group
   * and a message every five minutes is the database gate. That is what is
   * worth proving here rather than in a unit test.
   */
  describe('when the stop moves to break-even', () => {
    /**
     * Put a trade's levels where the window reached: break-even triggers
     * early in the move, with the targets and the stop beyond anything the
     * window touches, so the run arms the lock and nothing else.
     */
    const armable = async ({ targetsReached = false } = {}) => {
      window = { from: 0, to: 300 };
      await runScan({ env, now: Date.now() });
      const [trade] = await openTrades(env);
      expect(trade, 'the fixture must leave a trade open').toBeTruthy();

      /**
       * Every scanned pair opens a trade off the same fixture, and the rest
       * of them resolve normally on the next run. Dropping them leaves one
       * trade in play, so `armed` and `resolved` are exact rather than
       * "at least one" — a count that can be satisfied by something else is
       * not an assertion.
       */
      await pool.query('delete from signals where id <> $1 and result = $2', [trade.id, 'open']);

      const entryIdx = candles.findIndex((c) => c.time === Number(trade.bar_time));
      const after = candles.slice(entryIdx + 1, 300);
      const long = trade.direction === 'LONG';
      const entry = Number(trade.entry);
      const best = long ? Math.max(...after.map((c) => c.high)) : Math.min(...after.map((c) => c.low));
      const worst = long ? Math.min(...after.map((c) => c.low)) : Math.max(...after.map((c) => c.high));
      const reach = best - entry;
      const far = Math.abs(reach) * 3;

      /**
       * The trigger sits a third of the way into the move, so the window
       * crosses it. The LOCK is put beyond anything the window touches,
       * which is not where the real rule puts it — the rule locks a pip
       * past entry. That is deliberate: with a realistic lock the fixture
       * retraces through it and the trade STOPS OUT inside the same replay,
       * which is a closed trade and a different test. What is under test
       * here is that the move is announced exactly once, so the stop is
       * placed where it cannot also end the trade.
       */
      const trigger = entry + reach * 0.33;
      const lock = long ? worst - far : worst + far;
      // Targets reached or not, as asked; the stop always out of range.
      const targets = targetsReached
        ? [entry + reach * 0.5, long ? best + far : best - far, long ? best + far * 2 : best - far * 2]
        : [long ? best + far : best - far, long ? best + far * 2 : best - far * 2, long ? best + far * 3 : best - far * 3];

      await pool.query(
        `update signals set targets = $1::jsonb, take_profit = $2, stop_loss = $3,
                            break_even = $4, break_even_stop = $5
          where id = $6`,
        [JSON.stringify(targets), targets[2], long ? worst - far * 2 : worst + far * 2, trigger, lock, trade.id],
      );
      return trade;
    };

    it('announces the move once, however many times it is re-scanned', async () => {
      const notifyEnv = { ...env, TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '42' };
      const trade = await armable();

      sent.length = 0;
      const second = await runScan({ env: notifyEnv, now: Date.now() });
      expect(second.resolved, 'the trade must still be running, not closed').toBe(0);
      expect(second.armed).toBe(1);
      const locked = sent.filter((m) => m.includes('STOP MOVED TO BREAK-EVEN'));
      expect(locked.length).toBe(1);
      expect(locked[0]).toContain(trade.symbol);

      // The replay still sees the stop at break-even on every later scan.
      // None of them is news. This is the gate the whole design rests on.
      sent.length = 0;
      const third = await runScan({ env: notifyEnv, now: Date.now() });
      expect(third.armed).toBe(0);
      expect(sent.filter((m) => m.includes('STOP MOVED TO BREAK-EVEN'))).toEqual([]);
    });

    it('records the move on the row even when it says nothing', async () => {
      const trade = await armable({ targetsReached: true });
      const notifyEnv = { ...env, TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '42' };

      sent.length = 0;
      const second = await runScan({ env: notifyEnv, now: Date.now() });

      /**
       * A target banked in the same run, so the lock is recorded silently:
       * "your stop is safe" after "TP1 banked" reads backwards, and the
       * target message already says the trade cannot lose.
       */
      expect(second.armed).toBe(0);
      expect(sent.filter((m) => m.includes('STOP MOVED TO BREAK-EVEN'))).toEqual([]);
      expect(sent.some((m) => m.includes('TARGET HIT'))).toBe(true);

      // Recorded all the same, so it can never fire later.
      const row = (await recentSignals({}, env)).find((r) => r.id === trade.id);
      expect(Number(row.break_even_at)).toBeGreaterThan(0);
    });
  });

  /**
   * A BAR IS RECORDED ON THE FIRST SCAN AFTER IT CLOSES.
   *
   * The old guard skipped any signal whose bar was the NEWEST in the
   * provider's response, as a stand-in for "still forming". But the next
   * bar does not appear in the feed until a tick prints in it, so a scan
   * seconds after a close still saw the just-closed bar as newest and
   * refused it — costing a full scan interval, every time. It was invisible
   * because it looked like the cron running late.
   *
   * These two cases are the whole rule, and neither was asserted before.
   */
  describe('when a closed bar becomes recordable', () => {
    /** The newest bar the detector actually produces a signal on. */
    const newestSignalBar = async () => {
      await runScan({ env, now: (candles[299].time + 10 * 3600) * 1000 });
      const rows = await recentSignals({ limit: 1000 }, env);
      const max = rows.reduce((a, r) => Math.max(a, Number(r.bar_time)), 0);
      await pool.query('truncate signals, scanner_runs, push_subs restart identity');
      expect(max, 'the fixture must produce a signal to test the boundary').toBeGreaterThan(0);
      return max;
    };

    it('records a bar the moment its close time has passed', async () => {
      window = { from: 0, to: 300 };
      const bar = await newestSignalBar();

      // Exactly at the close, with NO later bar in the feed — the state the
      // provider is in for the first seconds after a bar ends.
      const out = await runScan({ env, now: (bar + 3600) * 1000 });
      expect(out.recorded).toBeGreaterThan(0);

      const rows = await recentSignals({ limit: 1000 }, env);
      expect(rows.some((r) => Number(r.bar_time) === bar), 'the just-closed bar must be recorded').toBe(
        true,
      );
    });

    it('refuses the same bar one second before it closes', async () => {
      window = { from: 0, to: 300 };
      const bar = await newestSignalBar();

      await runScan({ env, now: (bar + 3600 - 1) * 1000 });
      const rows = await recentSignals({ limit: 1000 }, env);
      expect(rows.some((r) => Number(r.bar_time) === bar), 'a forming bar must never be recorded').toBe(
        false,
      );
    });
  });
});
