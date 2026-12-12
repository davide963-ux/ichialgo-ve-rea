/**
 * Every statement in db.mjs, run against a real PostgreSQL server.
 *
 * WHY THIS IS AN INTEGRATION TEST AND NOT A MOCK
 * ──────────────────────────────────────────────
 * A mocked database proves that db.mjs calls a function. It does not prove
 * that `jsonb_to_recordset` lists the columns the table actually has, that
 * `on conflict (id) do nothing` has an index to conflict on, or that
 * `extract(epoch from bar_time)` returns what the UI expects. Those are the
 * things that break, and they only break in Postgres.
 *
 * The Neon driver talks HTTP to Neon's proxy and cannot address a local
 * server, so `setDriver` swaps in the adapter below — a tagged template over
 * `pg` with neon()'s exact shape (rows array, plus `.query` for raw text).
 * The SQL is unchanged; only the transport differs.
 *
 * Skipped automatically when TEST_DATABASE_URL is unset, so a normal
 * `npm test` on a machine with no Postgres still passes. CI and anyone
 * changing this file should set it:
 *
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/ichialgo npm test
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSchemaPool, pgDriver } from './pgTestHarness.mjs';
import {
  closeTrade,
  finishRun,
  migrate,
  openTrades,
  recentSignals,
  recordSignals,
  resetClient,
  setDriver,
  signalStats,
  advanceTrade,
  armBreakEven,
  scrubErrors,
  countSignalsSince,
  lastRun,
  startRun,
} from './db.mjs';

const URL_ = process.env.TEST_DATABASE_URL;
const run = URL_ ? describe : describe.skip;

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'db', 'migrations');

run('db.mjs against PostgreSQL', () => {
  let pool;
  let restore;
  const env = { DATABASE_URL: URL_ };

  beforeAll(async () => {
    // Private schema: scanner.e2e.test.mjs runs in a parallel worker and
    // truncates the same table names.
    pool = await createSchemaPool(URL_, 'test_db');
    restore = setDriver(() => pgDriver(pool));

    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((name) => ({ name, text: readFileSync(join(migrationsDir, name), 'utf8') }));

    // The schema was just created empty, so this proves the migration BUILDS
    // the tables rather than finding them already there.
    const ran = await migrate(files, env);
    expect(ran.length, 'the migration must actually apply').toBeGreaterThan(0);
  });

  afterAll(async () => {
    if (restore) setDriver(restore);
    resetClient();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('truncate signals, scanner_runs, push_subs restart identity');
  });

  const row = (over = {}) => ({
    id: 'ichimoku|EUR/USD|30M|1000',
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: 1_700_000_000,
    detected_at: 1_700_000_060,
    source: 'candle',
    kumo: 'above',
    kijun: 1.0998,
    tenkan: 1.1005,
    senkou_a: 1.097,
    senkou_b: 1.096,
    distance_pips: 2,
    range_pips: 75,
    senkou_ahead_a: 1.1005,
    senkou_ahead_b: 1.0965,
    cloud_pips: 10,
    entry_type: 'pullback',
    break_even: 1.101,
    break_even_stop: 1.1001,
    targets: [1.102, 1.104, 1.106],
    score: 4,
    checks_total: 4,
    checks: [
      { label: 'Cloud in effect bullish', pass: true, detail: '1.097 vs 1.096', required: true },
      { label: 'Cloud 26 bars ahead bullish', pass: true, detail: '1.1005 vs 1.0965', required: true },
      { label: 'Chikou free', pass: null, detail: 'too few bars', required: true },
      { label: 'Tenkan above Kijun', pass: true, detail: '1.1005 vs 1.0998', required: true },
    ],
    direction: 'LONG',
    entry: 1.1,
    stop_loss: 1.099,
    take_profit: 1.102,
    stop_pips: 10,
    result: 'open',
    ...over,
  });

  it('is idempotent: a second migrate() applies nothing', async () => {
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((name) => ({ name, text: readFileSync(join(migrationsDir, name), 'utf8') }));
    expect(await migrate(files, env)).toEqual([]);
  });

  it('inserts a batch and reads it back with the times as epoch seconds', async () => {
    // The IDS, not a count. The notifier announces exactly this set, so
    // "which rows were new" is the property worth pinning. See notify.mjs.
    expect(await recordSignals([row(), row({ id: 'b', symbol: 'USD/JPY', bar_time: 1_700_003_600 })], env)).toEqual([
      row().id,
      'b',
    ]);
    const back = await recentSignals({}, env);
    expect(back).toHaveLength(2);
    // Newest first, and bar_time survives the timestamptz round trip as the
    // same number the UI formats.
    expect(Number(back[0].bar_time)).toBe(1_700_003_600);
    expect(back[0].symbol).toBe('USD/JPY');
    expect(back[1].kumo).toBe('above');
    expect(Number(back[1].score)).toBe(4);
    expect(Number(back[1].checks_total)).toBe(4);
    /**
     * The check list has to survive the jsonb round trip intact — labels,
     * booleans and, critically, a null `pass`. Flattening "not knowable" to
     * false would make the history unable to tell a failed check from an
     * unanswerable one, which is the distinction the column exists for.
     */
    expect(back[1].checks).toHaveLength(4);
    expect(back[1].checks[0].pass).toBe(true);
    expect(back[1].checks[2].pass).toBeNull();
    expect(back[1].checks[3].label).toBe('Tenkan above Kijun');
    expect(back[1].checks[1].required).toBe(true);
  });

  /**
   * The rule the whole re-reading design rests on: the scanner looks at the
   * last few bars every run, so it offers the same signal repeatedly and the
   * database must take it once.
   */
  it('takes a repeated signal exactly once, and does not touch the stored row', async () => {
    await recordSignals([row()], env);
    // Empty, so nothing is announced for a signal that was already stored.
    expect(await recordSignals([row({ entry: 9.9, score: 1 })], env)).toEqual([]);
    const [stored] = await recentSignals({}, env);
    expect(Number(stored.entry)).toBe(1.1);
    expect(Number(stored.score)).toBe(4);
  });

  it('never resurrects a closed trade when its bar is offered again', async () => {
    await recordSignals([row()], env);
    await closeTrade(
      { id: row().id, result: 'tp', exitPrice: 1.102, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 20 },
      env,
    );
    // The lookback window reaches back over it on the next run.
    expect(await recordSignals([row()], env)).toEqual([]);
    const [stored] = await recentSignals({}, env);
    expect(stored.result).toBe('tp');
    expect(Number(stored.result_pips)).toBe(20);
  });

  it('lists only open trades, oldest first', async () => {
    await recordSignals(
      [
        row({ id: 'old', bar_time: 1_700_000_000 }),
        row({ id: 'new', bar_time: 1_700_003_600 }),
        row({ id: 'done', bar_time: 1_700_001_000, result: 'sl' }),
        row({ id: 'skip', bar_time: 1_700_001_500, result: 'expired' }),
      ],
      env,
    );
    const open = await openTrades(env);
    expect(open.map((t) => t.id)).toEqual(['old', 'new']);
    expect(Number(open[0].bar_time)).toBe(1_700_000_000);
  });

  /**
   * The concurrency guard. Two scanner invocations can overlap, and the
   * second must not overwrite an outcome the first already recorded.
   */
  it('closes a trade once; a second close changes nothing', async () => {
    await recordSignals([row()], env);
    const first = await closeTrade(
      { id: row().id, result: 'sl', exitPrice: 1.099, exitAt: 1_700_005_000, barsHeld: 1, resultPips: -10 },
      env,
    );
    const second = await closeTrade(
      { id: row().id, result: 'tp', exitPrice: 1.102, exitAt: 1_700_009_000, barsHeld: 5, resultPips: 20 },
      env,
    );
    expect(first).toBe(true);
    expect(second).toBe(false);
    const [stored] = await recentSignals({}, env);
    expect(stored.result).toBe('sl');
    expect(Number(stored.result_pips)).toBe(-10);
  });

  it('filters by symbol, and treats no symbol as every pair', async () => {
    await recordSignals([row(), row({ id: 'j', symbol: 'USD/JPY' })], env);
    expect(await recentSignals({ symbol: 'USD/JPY' }, env)).toHaveLength(1);
    expect(await recentSignals({ symbol: null }, env)).toHaveLength(2);
  });

  /**
   * The table holds rows from the retired EMA50-touch strategy — 0002 dropped
   * its indicator columns but kept the rows, because they are real
   * observations. Reads must not mix the two, or the history page would show
   * one strategy's ticket with another's nulls and average them together.
   */
  it('keeps a retired strategy’s rows out of the reads and out of the stats', async () => {
    await recordSignals(
      [
        row({ id: 'now', result: 'tp' }),
        row({ id: 'then', strategy: 'ema50-touch', result: 'tp', bar_time: 1_700_000_500 }),
      ],
      env,
    );
    await pool.query(`update signals set result_pips = 20`);

    const rows = await recentSignals({}, env);
    expect(rows.map((r) => r.id)).toEqual(['now']);

    const [eur] = await signalStats(env);
    expect(Number(eur.total)).toBe(1);
    expect(Number(eur.net_pips)).toBe(20); // not 40: the retired row is not added in

    // Asked for explicitly, it is still there — nothing was deleted.
    expect((await recentSignals({ strategies: ['ema50-touch'] }, env)).map((r) => r.id)).toEqual(['then']);

    // But an open trade is resolved whatever produced it, or the open count
    // grows for ever with trades nothing is tracking.
    await pool.query(`update signals set result = 'open', result_pips = null`);
    expect((await openTrades(env)).map((t) => t.id).sort()).toEqual(['now', 'then']);
  });

  it('caps the limit rather than letting a request ask for the whole table', async () => {
    await recordSignals(
      Array.from({ length: 5 }, (_, i) => row({ id: `s${i}`, bar_time: 1_700_000_000 + i * 60 })),
      env,
    );
    expect(await recentSignals({ limit: 2 }, env)).toHaveLength(2);
    expect(await recentSignals({ limit: 99999 }, env)).toHaveLength(5); // capped, not rejected
    expect(await recentSignals({ limit: 0 }, env)).toHaveLength(5); // floored to the default
  });

  /** Totals are per symbol because adding a JPY pip to a EUR/USD pip is wrong. */
  it('reports stats per pair, counting only resolved trades in the pip total', async () => {
    await recordSignals(
      [
        row({ id: 'a', result: 'tp', bar_time: 1 }),
        row({ id: 'b', result: 'sl', bar_time: 2 }),
        row({ id: 'c', result: 'open', bar_time: 3 }),
        row({ id: 'd', result: 'expired', bar_time: 4 }),
        row({ id: 'e', symbol: 'USD/JPY', result: 'tp', bar_time: 5 }),
      ],
      env,
    );
    await pool.query(`update signals set result_pips = 20 where id in ('a','e')`);
    await pool.query(`update signals set result_pips = -10 where id = 'b'`);
    // An open trade has no result yet; it must not be counted as a zero.
    await pool.query(`update signals set result_pips = null where id in ('c','d')`);

    const stats = await signalStats(env);
    const eur = stats.find((s) => s.symbol === 'EUR/USD');
    expect(Number(eur.total)).toBe(4);
    expect(Number(eur.open)).toBe(1);
    expect(Number(eur.expired)).toBe(1);
    expect(Number(eur.net_pips)).toBe(10); // +20 − 10, open and expired excluded
    expect(stats.find((s) => s.symbol === 'USD/JPY')).toBeTruthy();
  });

  /**
   * One strategy, two entries, and they must stay separable in the stats.
   *
   * This is not bookkeeping tidiness. The breakout's stop goes beyond the far
   * cloud edge and the pullback's just beyond Kijun, so the two risk very
   * different amounts per trade; a net-pips total that pooled them would be
   * summing unlike bets and presenting the result as one number. Grouping by
   * entry_type is what keeps the two readable separately while they share
   * every other column.
   */
  it('keeps the two entries apart in the stats, while sharing a strategy id', async () => {
    await recordSignals(
      [
        row({ id: 'a', entry_type: 'pullback', result: 'tp' }),
        row({ id: 'b', entry_type: 'pullback', result: 'tp', bar_time: 1_700_000_100 }),
        row({ id: 'c', entry_type: 'breakout', result: 'sl', bar_time: 1_700_000_200 }),
      ],
      env,
    );
    await pool.query(`update signals set result_pips = 20 where result = 'tp'`);
    await pool.query(`update signals set result_pips = -10 where result = 'sl'`);

    // All three are the one live strategy, so all three come back.
    expect(await recentSignals({}, env)).toHaveLength(3);
    expect((await recentSignals({}, env)).map((r) => r.entry_type).sort()).toEqual([
      'breakout',
      'pullback',
      'pullback',
    ]);

    const stats = await signalStats(env);
    expect(stats).toHaveLength(2); // one row per (strategy, entry_type, symbol)
    const byEntry = new Map(stats.map((s) => [s.entry_type, s]));
    expect(Number(byEntry.get('pullback').net_pips)).toBe(40);
    expect(Number(byEntry.get('breakout').net_pips)).toBe(-10);
    expect(Number(byEntry.get('pullback').total)).toBe(2);
  });

  it('records a scanner run from start to finish', async () => {
    const id = await startRun({ source: 'token' }, env);
    expect(id).toBeTruthy();
    await finishRun(id, { ok: true, scanned: 7, recorded: 2, resolved: 1, errors: [], detail: { a: 1 } }, env);
    const [r] = await pool.query('select * from scanner_runs where id = $1', [id]).then((x) => x.rows);
    expect(r.ok).toBe(true);
    expect(r.scanned).toBe(7);
    expect(r.finished_at).toBeTruthy();
    expect(r.detail).toEqual({ a: 1 });
    expect(r.source).toBe('token');
  });

  /**
   * The source is nullable on purpose: a run whose trigger was not recorded
   * must not be stored as a measured one. See 0009_scan_source.sql.
   */
  it('stores an unnamed trigger as NULL rather than inventing one', async () => {
    const id = await startRun({}, env);
    const [r] = await pool.query('select source from scanner_runs where id = $1', [id]).then((x) => x.rows);
    expect(r.source).toBeNull();
  });

  describe('advanceTrade — banking a target on a running trade', () => {
    it('writes the progress and says it moved', async () => {
      await recordSignals([row()], env);
      expect(await advanceTrade({ id: row().id, targetsHit: 2 }, env)).toBe(true);
      const [stored] = await recentSignals({}, env);
      expect(stored.targets_hit).toBe(2);
      expect(stored.result).toBe('open');
    });

    /**
     * THE GATE THAT STOPS A MESSAGE EVERY FIFTEEN MINUTES.
     *
     * The resolver replays each open trade from its entry bar on every
     * scan, so it reports the same "two targets banked" on every run until
     * the trade closes. Only a row that actually moved is news.
     */
    it('reports nothing the second time the same progress is offered', async () => {
      await recordSignals([row()], env);
      expect(await advanceTrade({ id: row().id, targetsHit: 2 }, env)).toBe(true);
      expect(await advanceTrade({ id: row().id, targetsHit: 2 }, env)).toBe(false);
    });

    it('only ever moves forward', async () => {
      // A run holding fewer candles can see fewer fills. It must not walk
      // a trade backwards and then re-announce the target on the next run.
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 2 }, env);
      expect(await advanceTrade({ id: row().id, targetsHit: 1 }, env)).toBe(false);
      const [stored] = await recentSignals({}, env);
      expect(stored.targets_hit).toBe(2);
    });

    it('refuses to touch a trade that has already closed', async () => {
      // A resolved row carries its final targets_hit. Editing it afterwards
      // would rewrite history that the stats already counted.
      await recordSignals([row()], env);
      await closeTrade(
        { id: row().id, result: 'tp1', exitPrice: 1.102, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 20, targetsHit: 1 },
        env,
      );
      expect(await advanceTrade({ id: row().id, targetsHit: 3 }, env)).toBe(false);
      const [stored] = await recentSignals({}, env);
      expect(stored.targets_hit).toBe(1);
    });

    it('ignores a nonsense count rather than writing it', async () => {
      await recordSignals([row()], env);
      expect(await advanceTrade({ id: row().id, targetsHit: 0 }, env)).toBe(false);
      expect(await advanceTrade({ id: row().id, targetsHit: NaN }, env)).toBe(false);
    });
  });

  /**
   * 0011 re-credits scaled-out trades with the distance they reached.
   * Asserted against the real migration file, because a data migration that
   * silently does nothing looks exactly like one that worked.
   */
  describe('0011 re-credits banked trades at the target distance', () => {
    /**
     * A fresh name per call. `migrate` records what it has applied and
     * skips it next time — which is the point of schema_migrations, and
     * would make every test after the first one assert against a migration
     * that never ran. The first version of these tests did exactly that.
     */
    let n = 0;
    const migration = () =>
      migrate(
        [
          {
            name: `0011_rerun_for_test_${++n}.sql`,
            text: readFileSync(join(migrationsDir, '0011_pips_to_target_distance.sql'), 'utf8'),
          },
        ],
        env,
      );

    it('recomputes a long that banked two of three targets', async () => {
      await recordSignals([row()], env);
      // row(): entry 1.1, targets [1.102, 1.104, 1.106]. TP2 is 40 pips.
      await closeTrade(
        { id: row().id, result: 'tp2', exitPrice: 1.104, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 18.67, targetsHit: 2 },
        env,
      );
      await migration();
      expect(Number((await recentSignals({}, env))[0].result_pips)).toBeCloseTo(40, 4);
    });

    it('recomputes a short in the right direction', async () => {
      await recordSignals([row({ direction: 'SHORT', entry: 1.1, targets: [1.098, 1.096, 1.094] })], env);
      await closeTrade(
        { id: row().id, result: 'tp1', exitPrice: 1.098, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 6.7, targetsHit: 1 },
        env,
      );
      await migration();
      expect(Number((await recentSignals({}, env))[0].result_pips)).toBeCloseTo(20, 4);
    });

    it('uses yen pip size on a yen cross', async () => {
      await recordSignals(
        [row({ symbol: 'USD/JPY', entry: 155.0, targets: [155.2, 155.4, 155.6], stop_loss: 154.8 })],
        env,
      );
      await closeTrade(
        { id: row().id, result: 'tp1', exitPrice: 155.2, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 6.7, targetsHit: 1 },
        env,
      );
      await migration();
      expect(Number((await recentSignals({}, env))[0].result_pips)).toBeCloseTo(20, 4);
    });

    it('leaves a stop-out alone, because it was never weighted wrongly', async () => {
      // Nothing banked means the stop closed the whole remaining position —
      // a fraction of one — so the old figure is already the full distance.
      await recordSignals([row()], env);
      await closeTrade(
        { id: row().id, result: 'sl', exitPrice: 1.099, exitAt: 1_700_007_200, barsHeld: 2, resultPips: -10, targetsHit: 0 },
        env,
      );
      await migration();
      expect(Number((await recentSignals({}, env))[0].result_pips)).toBeCloseTo(-10, 6);
    });

    it('clears banked_pips on open rows so the next scan refills them', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 6.7 }, env);
      await migration();
      const [open] = await openTrades(env);
      expect(open.banked_pips).toBeNull();
      // The progress itself is kept: the trade has still reached that target.
      expect(Number(open.targets_hit)).toBe(1);
    });
  });

  /**
   * The break-even gate. The replay reports the move on every scan from the
   * moment it happens until the trade closes, so without this the group
   * would get the same message every five minutes for hours.
   */
  describe('armBreakEven — telling the group once', () => {
    it('records the move and calls it news exactly once', async () => {
      await recordSignals([row()], env);
      expect(await armBreakEven({ id: row().id }, env)).toBe(true);
      // Every later scan still sees the stop at break-even. None is news.
      expect(await armBreakEven({ id: row().id }, env)).toBe(false);
      expect(await armBreakEven({ id: row().id }, env)).toBe(false);
    });

    it('stamps the row so the page can see where the stop is', async () => {
      await recordSignals([row()], env);
      expect((await openTrades(env))[0].break_even_at).toBeNull();
      await armBreakEven({ id: row().id }, env);
      expect(Number((await openTrades(env))[0].break_even_at)).toBeGreaterThan(0);
    });

    it('is not news on a trade that has already closed', async () => {
      await recordSignals([row()], env);
      await closeTrade(
        { id: row().id, result: 'sl', exitPrice: 1.098, exitAt: 1_700_007_200, barsHeld: 2, resultPips: -20, targetsHit: 0 },
        env,
      );
      expect(await armBreakEven({ id: row().id }, env)).toBe(false);
    });

    it('is not news for a trade that does not exist', async () => {
      expect(await armBreakEven({ id: 'nothing' }, env)).toBe(false);
    });
  });

  /**
   * 0012's backfill. A data migration that silently does nothing looks
   * exactly like one that worked, so it is asserted against the real file.
   */
  describe('0012 backfills times for trades already running', () => {
    let n = 0;
    const migration = () =>
      migrate(
        [
          {
            name: `0012_rerun_for_test_${++n}.sql`,
            text: readFileSync(join(migrationsDir, '0012_target_times.sql'), 'utf8'),
          },
        ],
        env,
      );

    /** Clear the column so the backfill has something to find. */
    const untime = async () => {
      const [r] = await openTrades(env);
      await advanceTrade({ id: row().id, targetsHit: r.targets_hit ?? 1 }, env);
      await pool.query('update signals set target_times = null where id = $1', [row().id]);
    };

    it('files a banked target under the entry bar, the one date the row has', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 40 }, env);
      await untime();

      await migration();
      const times = (await openTrades(env))[0].target_times;
      // row() enters at bar_time 1_700_000_000.
      expect(Number(times[0])).toBeCloseTo(1_700_000_000, 0);
      expect(Number(times[1])).toBeCloseTo(1_700_000_000, 0);
      // The target that has NOT banked stays untimed.
      expect(times[2]).toBeNull();
    });

    it('leaves a running trade that banked nothing untouched', async () => {
      await recordSignals([row()], env);
      await migration();
      expect((await openTrades(env))[0].target_times).toBeNull();
    });

    /**
     * Closed rows are deliberately left untimed: giving them times would
     * move historical pips from the day each trade closed to the day each
     * target banked, restating every day and week already reported.
     */
    it('leaves closed history untimed, so no past period is restated', async () => {
      await recordSignals([row()], env);
      await closeTrade(
        { id: row().id, result: 'tp2', exitPrice: 1.104, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 40, targetsHit: 2 },
        env,
      );
      await migration();
      expect((await recentSignals({}, env))[0].target_times).toBeNull();
    });
  });

  describe('a running trade that has banked a target counts as a win', () => {
    /**
     * Once a target fills, the exit rule records the trade as tp<n>
     * whatever happens to the remainder — a stop on the rest still reads
     * tp1, never sl. So the win/loss question is already answered and only
     * the size is open.
     */
    it('counts it in won, and keeps tp for finished winners only', async () => {
      await recordSignals([row(), row({ id: 'b', symbol: 'EUR/USD', bar_time: 1_700_003_600 })], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 7 }, env);

      const [st] = await signalStats(env);
      expect(Number(st.open)).toBe(2);
      expect(Number(st.open_winning)).toBe(1);
      expect(Number(st.won)).toBe(1);
      // Still zero: nothing has FINISHED as a winner yet.
      expect(Number(st.tp)).toBe(0);
    });

    it('adds the banked pips while open and the final pips once closed, never both', async () => {
      // result_pips on a closed trade already includes what was banked on
      // the way, so adding banked_pips too would double-count every
      // scaled-out trade.
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 7 }, env);
      expect(Number((await signalStats(env))[0].net_pips)).toBeCloseTo(7, 6);

      await closeTrade(
        { id: row().id, result: 'tp2', exitPrice: 1.102, exitAt: 1_700_007_200, barsHeld: 2, resultPips: 25, targetsHit: 2 },
        env,
      );
      const [after] = await signalStats(env);
      expect(Number(after.net_pips)).toBeCloseTo(25, 6);
      expect(Number(after.open_winning)).toBe(0);
      expect(Number(after.won)).toBe(1);
      expect(Number(after.tp)).toBe(1);
    });

    it('leaves a trade with nothing banked undecided', async () => {
      await recordSignals([row()], env);
      const [st] = await signalStats(env);
      expect(Number(st.won)).toBe(0);
      expect(Number(st.open_winning)).toBe(0);
      expect(Number(st.net_pips)).toBe(0);
    });

    it('stores the banked pips on the open row for the page to read', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 12.5 }, env);
      const [open] = await openTrades(env);
      expect(Number(open.banked_pips)).toBeCloseTo(12.5, 6);
      expect(Number(open.targets_hit)).toBe(2);
    });

    /**
     * Rows that reached their target before banked_pips existed sit at the
     * current count with a null pip figure. They must be fillable WITHOUT
     * re-announcing a target the reader was told about hours ago.
     */
    it('backfills a missing pip figure silently, without calling it news', async () => {
      await recordSignals([row()], env);
      expect(await advanceTrade({ id: row().id, targetsHit: 2 }, env)).toBe(true);
      expect((await openTrades(env))[0].banked_pips).toBeNull();

      // Same count, now with a figure: written, but NOT announced.
      expect(await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 12.5 }, env)).toBe(false);
      expect(Number((await openTrades(env))[0].banked_pips)).toBeCloseTo(12.5, 6);
    });

    /**
     * The per-target times 0012 added. A period is credited with what a
     * trade gained INSIDE it, so these timestamps are what decides which day
     * a banked target's pips land on — and a time that moves moves pips
     * between days that have already been reported.
     */
    it('stamps the filled targets, and only the filled ones', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 12.5 }, env);
      const times = (await openTrades(env))[0].target_times;
      expect(times).toHaveLength(3);
      expect(Number(times[0])).toBeGreaterThan(0);
      expect(Number(times[1])).toBeGreaterThan(0);
      expect(times[2]).toBeNull();
    });

    it('never re-stamps a target it has already timed', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 7 }, env);
      const first = Number((await openTrades(env))[0].target_times[0]);

      // A later scan takes the trade further, and separately backfills a pip
      // figure. Neither may drag TP1's time forward into a new day.
      await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 12.5 }, env);
      await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: null }, env);
      const after = (await openTrades(env))[0].target_times;
      expect(Number(after[0])).toBe(first);
      expect(Number(after[1])).toBeGreaterThanOrEqual(first);
    });

    it('does not rewrite a pip figure it already has', async () => {
      // The replay recomputes this every scan; float jitter must not churn
      // the table or, worse, look like progress.
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 7 }, env);
      expect(await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 7.0000001 }, env)).toBe(false);
      expect(Number((await openTrades(env))[0].banked_pips)).toBeCloseTo(7, 6);
    });
  });

  describe('countSignalsSince — the dashboard\'s "signals today"', () => {
    it('is zero, not an error, when nothing has been recorded', async () => {
      expect(await countSignalsSince(0, env)).toBe(0);
    });

    it('counts only what was detected at or after the moment given', async () => {
      // detected_at, not bar_time: the question is "what did the scanner
      // find today", and a catch-up run can record an old bar today.
      await recordSignals(
        [
          row({ id: 'early', detected_at: 1_700_000_000 }),
          row({ id: 'late', symbol: 'USD/JPY', bar_time: 1_700_003_600, detected_at: 1_700_090_000 }),
        ],
        env,
      );
      expect(await countSignalsSince(0, env)).toBe(2);
      expect(await countSignalsSince(1_700_000_000, env)).toBe(2);
      expect(await countSignalsSince(1_700_000_001, env)).toBe(1);
      expect(await countSignalsSince(1_700_090_001, env)).toBe(0);
    });

    it('ignores rows from retired strategies', async () => {
      // The table still holds observations from rules that no longer run.
      // Counting them under "signals today" would report another
      // strategy's work as this one's.
      await recordSignals([row({ id: 'old-rule', strategy: 'ema50-touch', detected_at: 1_700_090_000 })], env);
      expect(await countSignalsSince(0, env)).toBe(0);
    });
  });

  describe('lastRun — the heartbeat the staleness indicator reads', () => {
    it('is null when the scanner has never run', async () => {
      expect(await lastRun(env)).toBeNull();
    });

    it('returns the newest run, not the newest SUCCESSFUL one', async () => {
      // This is load-bearing. A recent run that failed and a trigger that
      // stopped firing are different repairs, so the read must not skip
      // past a failure to find the last good scan — that would make a
      // broken scanner look exactly like a dead cron.
      const old = await startRun({ source: 'oidc' }, env);
      await finishRun(old, { ok: true, scanned: 7, recorded: 1, resolved: 0, errors: [] }, env);
      const newer = await startRun({ source: 'token' }, env);
      await finishRun(
        newer,
        { ok: false, scanned: 7, recorded: 0, resolved: 0, errors: ['EUR/USD: feed down', 'USD/JPY: feed down'] },
        env,
      );

      const got = await lastRun(env);
      expect(got.id).toBe(String(newer));
      expect(got.ok).toBe(false);
      expect(got.source).toBe('token');
      expect(got.errorCount).toBe(2);
    });

    it('reports an in-flight run with a null finishedAt', async () => {
      // Started, not yet finished. The client distinguishes "running now"
      // from "died mid-run" by the age of it, so the null has to survive.
      await startRun({ source: 'token' }, env);
      const got = await lastRun(env);
      expect(got.finishedAt).toBeNull();
      expect(got.ok).toBeNull();
    });

    it('returns timestamps in seconds, like every other read here', async () => {
      const id = await startRun({ source: 'token' }, env);
      await finishRun(id, { ok: true, scanned: 7, recorded: 0, resolved: 0, errors: [] }, env);
      const got = await lastRun(env);
      // Seconds, not milliseconds: within a minute of the test's own clock.
      expect(Math.abs(got.startedAt - Math.floor(Date.now() / 1000))).toBeLessThan(60);
    });

    it('counts no errors as zero, not null', async () => {
      const id = await startRun({ source: 'oidc' }, env);
      await finishRun(id, { ok: true, scanned: 7, recorded: 0, resolved: 0, errors: [] }, env);
      expect((await lastRun(env)).errorCount).toBe(0);
    });
  });

  it('does nothing, rather than throwing, for an empty batch or a null run', async () => {
    expect(await recordSignals([], env)).toEqual([]);
    await expect(finishRun(null, { ok: true, scanned: 0, recorded: 0, resolved: 0, errors: [] }, env)).resolves.toBeUndefined();
  });

  /** The trigger, which is the only thing that maintains updated_at. */
  it('bumps updated_at when a row changes', async () => {
    await recordSignals([row()], env);
    const before = await pool.query('select updated_at from signals').then((r) => r.rows[0].updated_at);
    await new Promise((r) => setTimeout(r, 10));
    await closeTrade({ id: row().id, result: 'tp', exitPrice: 1.102, exitAt: 1_700_005_000, barsHeld: 1, resultPips: 20 }, env);
    const after = await pool.query('select updated_at from signals').then((r) => r.rows[0].updated_at);
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });
});

/**
 * The UPGRADE path, which the suite above cannot cover.
 *
 * Everything else here migrates an EMPTY schema, so it proves the migrations
 * build the right tables from nothing. Production is not empty: the Neon
 * database has 0001 applied and rows written by the retired EMA50-touch
 * strategy, and 0002 drops NOT NULL columns out from under them.
 *
 * Those are different operations with different ways to fail — a drop of a
 * column some index or constraint still depends on, a new check constraint
 * that existing rows violate — and the only way to know is to do it in that
 * order, with a row in the table.
 */
run('migrating a database that already holds the old strategy’s rows', () => {
  let pool;
  let restore;
  const env = { DATABASE_URL: URL_ };

  const read = (name) => readFileSync(join(migrationsDir, name), 'utf8');

  beforeAll(async () => {
    pool = await createSchemaPool(URL_, 'test_upgrade');
    restore = setDriver(() => pgDriver(pool));
  });

  afterAll(async () => {
    if (restore) setDriver(restore);
    resetClient();
    await pool?.end();
  });

  it('keeps the old rows and their tickets, and adds the new columns', async () => {
    // 1. The database as it stood before this change.
    await migrate([{ name: '0001_signals.sql', text: read('0001_signals.sql') }], env);

    // 2. A row of the old shape, written through the old column list. It has
    //    to go in as raw SQL: recordSignals now names the new columns.
    await pool.query(
      `insert into signals (
         id, strategy, symbol, timeframe, bar_time, detected_at, source,
         price, ema, atr, tolerance_pips, distance_pips,
         approach, outcome, trend, bias, counter_trend, ichimoku, ichimoku_score,
         direction, entry, stop_loss, take_profit, stop_pips, result, result_pips
       ) values (
         'ema50-touch|EUR/USD|30M|1000', 'ema50-touch', 'EUR/USD', '30M',
         to_timestamp(1700000000), to_timestamp(1700000060), 'candle',
         1.1, 1.1, 0.001, 2, 0.5, 'above', 'bounce', 'up', 'long', false,
         '{"score":4}'::jsonb, 4, 'LONG', 1.1, 1.099, 1.102, 10, 'tp', 20
       )`,
    );

    /**
     * 3. The change — every later migration, read from disk in order.
     *
     * Derived rather than listed. A hardcoded list builds a schema frozen
     * at whatever was current when the test was written, and the reads
     * below then name columns the table does not have. The wipe is left
     * out because this test is about the old rows SURVIVING, and 0008
     * deletes them by design; it has its own tests.
     */
    const later = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && f !== '0008_wipe_signals.sql')
      .sort()
      .map((name) => ({ name, text: read(name) }));
    const ran = await migrate(later, env);
    expect(ran, 'only the new migrations should apply').toEqual(
      later.map((f) => f.name).filter((n) => n !== '0001_signals.sql'),
    );

    // The observation survived: a ticket and a result are still a ticket and
    // a result whatever indicator produced them.
    const [old] = await pool.query(`select * from signals where strategy = 'ema50-touch'`).then((r) => r.rows);
    expect(old).toBeTruthy();
    expect(old.direction).toBe('LONG');
    expect(Number(old.entry)).toBe(1.1);
    expect(Number(old.result_pips)).toBe(20);
    expect(old.result).toBe('tp');

    // The indicator columns it no longer has.
    for (const gone of ['price', 'ema', 'atr', 'tolerance_pips', 'approach', 'outcome', 'trend', 'bias', 'counter_trend', 'ichimoku', 'ichimoku_score']) {
      expect(Object.hasOwn(old, gone), `${gone} should have been dropped`).toBe(false);
    }
    // The Ichimoku columns it has but cannot fill. Null, not zero: a zero
    // Kijun would be read as a price.
    for (const added of ['kumo', 'kijun', 'tenkan', 'senkou_a', 'senkou_b', 'range_pips', 'score', 'checks', 'cloud_pips', 'entry_type', 'break_even', 'break_even_stop', 'targets', 'targets_hit']) {
      expect(Object.hasOwn(old, added), `${added} should have been added`).toBe(true);
      expect(old[added], `${added} should be null on a legacy row`).toBeNull();
    }

    // And the upgraded table takes a new-shape row through the real writer.
    expect(
      await recordSignals(
        [
          {
            id: 'ichimoku|EUR/USD|30M|2000',
            strategy: 'ichimoku',
            symbol: 'EUR/USD',
            timeframe: '30M',
            bar_time: 1_700_003_600,
            detected_at: 1_700_003_660,
            source: 'candle',
            kumo: 'above',
            kijun: 1.0998,
            tenkan: 1.1005,
            senkou_a: 1.097,
            senkou_b: 1.096,
            distance_pips: 2,
            range_pips: 75,
            entry_type: 'pullback',
            score: 4,
            checks_total: 4,
            break_even: 1.101,
            break_even_stop: 1.1001,
            targets: [1.102, 1.104, 1.106],
            direction: 'LONG',
            entry: 1.1,
            stop_loss: 1.099,
            take_profit: 1.102,
            stop_pips: 10,
            result: 'open',
          },
        ],
        env,
      ),
    ).toEqual(['ichimoku|EUR/USD|30M|2000']);

    // The reads show the live strategy only, with both rows still on disk.
    expect((await recentSignals({}, env)).map((r) => r.strategy)).toEqual(['ichimoku']);
    expect(Number((await pool.query('select count(*) from signals')).rows[0].count)).toBe(2);
  });
});

/**
 * The one-off wipe, 0008.
 *
 * A migration that DELETES production rows is worth a test of its own, for
 * two reasons. It has to empty the table it is pointed at, or the request it
 * answers was not carried out — and it has to leave the archive behind, or
 * the decision becomes unrecoverable the moment it runs. Both are checked
 * against a schema built by the real migration chain rather than by hand.
 */
run('wiping the stored signals', () => {
  let pool;
  let restore;
  const env = { DATABASE_URL: URL_ };

  /** A minimal valid row; this block has its own, out of the first one's scope. */
  const row = (over = {}) => ({
    id: 'x',
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: 1_700_000_000,
    detected_at: 1_700_000_060,
    source: 'candle',
    kumo: 'above',
    kijun: 1.0998,
    distance_pips: 2,
    range_pips: 75,
    direction: 'LONG',
    entry: 1.1,
    stop_loss: 1.097,
    take_profit: 1.106,
    targets: [1.102, 1.104, 1.106],
    stop_pips: 30,
    result: 'open',
    ...over,
  });

  const read = (name) => readFileSync(join(migrationsDir, name), 'utf8');

  /** The one migration that changes DATA rather than shape. */
  const WIPE = '0008_wipe_signals.sql';

  /**
   * Every migration on disk, with the wipe withheld until asked for.
   *
   * It used to be "every file up to this name", which built a schema frozen
   * at 0008 — so the moment a later migration added a column, the reads in
   * these tests named a column their table did not have. Deriving the list
   * instead means a new migration is exercised here the day it lands, which
   * is the only way this stays a test of production's schema.
   */
  const chain = (includeWipe) =>
    readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && (includeWipe || f !== WIPE))
      .sort()
      .map((name) => ({ name, text: read(name) }));

  beforeAll(async () => {
    pool = await createSchemaPool(URL_, 'test_wipe');
    restore = setDriver(() => pgDriver(pool));
  });

  afterAll(async () => {
    if (restore) setDriver(restore);
    resetClient();
    await pool?.end();
  });

  it('empties the table and keeps a copy of what it removed', async () => {
    // Every schema migration, but NOT the wipe.
    await migrate(chain(false), env);

    await recordSignals(
      [row({ id: 'a' }), row({ id: 'b', bar_time: 1_700_000_100, result: 'tp2' })],
      env,
    );
    expect(await recentSignals({}, env)).toHaveLength(2);

    const ran = await migrate(chain(true), env);
    expect(ran).toEqual([WIPE]);

    // Nothing left to read, and nothing left open for the resolver to carry.
    expect(await recentSignals({}, env)).toEqual([]);
    expect(await openTrades(env)).toEqual([]);

    // But the rows still exist, so the decision can be taken back.
    const kept = await pool.query('select id from signals_archive_2026_11_28 order by id');
    expect(kept.rows.map((r) => r.id)).toEqual(['a', 'b']);
  });

  /**
   * The failure that would matter most: a wipe that ran again would delete
   * the fresh history as fast as the scanner wrote it. schema_migrations is
   * what prevents that, so it is asserted rather than assumed.
   */
  it('never runs a second time, whatever else is deployed after it', async () => {
    await recordSignals([row({ id: 'after-the-wipe' })], env);

    const again = await migrate(chain(true), env);
    expect(again, 'the wipe must not re-apply').toEqual([]);
    expect((await recentSignals({}, env)).map((r) => r.id)).toEqual(['after-the-wipe']);
  });
});

/**
 * 0016 removes two delisted pairs from the record.
 *
 * It is the second migration that changes DATA rather than shape, and the
 * riskier of the two: 0008 emptied the table outright, where this one has to
 * delete SOME rows and leave the rest exactly as they were. A WHERE clause
 * that is wrong in either direction is silent — too wide and the live book
 * goes with it, too narrow and the figures it was meant to fix do not move.
 */
run('dropping the retired pairs', () => {
  let pool;
  let restore;
  const env = { DATABASE_URL: URL_ };

  const row = (over = {}) => ({
    id: 'x',
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: 1_700_000_000,
    detected_at: 1_700_000_060,
    source: 'candle',
    kumo: 'above',
    kijun: 1.0998,
    distance_pips: 2,
    range_pips: 75,
    direction: 'LONG',
    entry: 1.1,
    stop_loss: 1.097,
    take_profit: 1.106,
    targets: [1.102, 1.104, 1.106],
    stop_pips: 30,
    result: 'tp1',
    ...over,
  });

  const read = (name) => readFileSync(join(migrationsDir, name), 'utf8');
  const DROP = '0016_drop_retired_pairs.sql';
  const chain = (includeDrop) =>
    readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && (includeDrop || f !== DROP))
      .sort()
      .map((name) => ({ name, text: read(name) }));

  beforeAll(async () => {
    pool = await createSchemaPool(URL_, 'test_drop_pairs');
    restore = setDriver(() => pgDriver(pool));
  });

  afterAll(async () => {
    if (restore) setDriver(restore);
    resetClient();
    await pool?.end();
  });

  it('removes both delisted pairs and leaves every other row untouched', async () => {
    await migrate(chain(false), env);
    await recordSignals(
      [
        row({ id: 'cad', symbol: 'USD/CAD', bar_time: 1_700_000_100 }),
        row({ id: 'chf', symbol: 'USD/CHF', bar_time: 1_700_000_200 }),
        row({ id: 'eur', symbol: 'EUR/USD', bar_time: 1_700_000_300 }),
        row({ id: 'jpy', symbol: 'USD/JPY', bar_time: 1_700_000_400 }),
        row({ id: 'chfjpy', symbol: 'CHF/JPY', bar_time: 1_700_000_500 }),
      ],
      env,
    );
    expect(await recentSignals({}, env)).toHaveLength(5);

    const ran = await migrate(chain(true), env);
    expect(ran).toEqual([DROP]);

    const left = (await recentSignals({}, env)).map((r) => r.symbol).sort();
    expect(left).toEqual(['CHF/JPY', 'EUR/USD', 'USD/JPY']);
  });

  it('does not take CHF/JPY with them, which only looks like one of the two', async () => {
    // 'USD/CHF' and 'CHF/JPY' share three letters; a LIKE '%CHF%' would eat
    // the pair that REPLACED USD/CHF.
    expect((await recentSignals({}, env)).map((r) => r.id)).toContain('chfjpy');
  });

  it('keeps a copy, so the decision can be taken back', async () => {
    const kept = await pool.query('select id, symbol from signals_retired_pairs_2026_12_12 order by id');
    expect(kept.rows.map((r) => r.id)).toEqual(['cad', 'chf']);
    expect(kept.rows.map((r) => r.symbol).sort()).toEqual(['USD/CAD', 'USD/CHF']);
  });

  /**
   * A delisted pair can still hold a live position. Deleting that row would
   * strand it: the scanner resolves against the row, so with the row gone
   * nothing would ever close the trade or tell the group how it ended.
   */
  it('leaves an OPEN trade on a dropped pair alone', async () => {
    await recordSignals([row({ id: 'cad-open', symbol: 'USD/CAD', bar_time: 1_700_000_600, result: 'open' })], env);
    // Re-running is a no-op, so prove the guard by applying the file itself.
    await pool.query(read(DROP));
    const open = (await openTrades(env)).map((t) => t.id);
    expect(open).toContain('cad-open');
  });

  it('never runs a second time', async () => {
    const again = await migrate(chain(true), env);
    expect(again, 'the drop must not re-apply').toEqual([]);
  });
});

/**
 * Scan errors reach a public page, so they are scrubbed and shortened on
 * the way out. The point is a reason a person can act on, without a key
 * ever riding along with it.
 */
describe('scrubErrors', () => {
  it('collapses one dead provider repeated across every pair', () => {
    const out = scrubErrors([
      'EUR/USD: Yahoo 429 for EUR/USD',
      'GBP/USD: Yahoo 429 for GBP/USD',
      'USD/JPY: Yahoo 429 for USD/JPY',
      'AUD/USD: Yahoo 429 for AUD/USD',
    ]);
    // Six pairs failing on one provider is one fact, not six.
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Yahoo 429');
  });

  it('keeps genuinely different reasons', () => {
    const out = scrubErrors(['EUR/USD: Yahoo 429', 'GBP/USD: Twelve Data 401']);
    expect(out).toHaveLength(2);
  });

  it('caps the list, because a page is not a log', () => {
    expect(scrubErrors(['a: 1', 'b: 2', 'c: 3', 'd: 4', 'e: 5'])).toHaveLength(3);
  });

  /**
   * Nothing puts a key in a message today. This is for the day something
   * wraps a request URL — finding an API key on the public dashboard is
   * not an acceptable way to discover that.
   */
  it('never lets a credential through', () => {
    for (const [raw, must] of [
      ['EUR/USD: failed https://api.td.com/x?apikey=abc123secret&interval=30min', 'apikey=***'],
      ['GBP/USD: bad token=supersecretvalue here', 'token=***'],
      ['USD/JPY: api_key=zzz', 'api_key=***'],
    ]) {
      const [got] = scrubErrors([raw]);
      expect(got, raw).toContain(must);
      expect(got, raw).not.toMatch(/abc123secret|supersecretvalue|zzz/);
    }
  });

  it('truncates something enormous rather than pasting it onto the page', () => {
    expect(scrubErrors([`EUR/USD: ${'x'.repeat(5000)}`])[0].length).toBeLessThanOrEqual(200);
  });

  it('is an empty list, not a crash, for anything unexpected', () => {
    for (const bad of [null, undefined, 'nope', 42, {}]) {
      expect(scrubErrors(bad), String(bad)).toEqual([]);
    }
  });
});
