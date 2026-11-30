/**
 * Closing a trade by hand.
 *
 * This is the only path where a person writes a result straight into the
 * history, so the arithmetic and the refusals both matter. A wrong pip
 * figure here is indistinguishable from a real one afterwards — by design,
 * since these rows carry no marker — so it has to be right when it is
 * written.
 */
import { describe, expect, it } from 'vitest';
import { MANUAL_RESULTS, closeByHand, manualPips } from './admin.mjs';
import { advanceTrade, recordSignals, resetClient, setDriver, migrate, recentSignals } from './db.mjs';
import { createSchemaPool, pgDriver } from './pgTestHarness.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach } from 'vitest';

describe('manualPips', () => {
  const base = {
    symbol: 'EUR/USD',
    direction: 'LONG',
    entry: 1.1,
    stop: 1.099,
    targetsCount: 3,
    targetsHit: 0,
    bankedPips: null,
  };

  it('is the whole move when nothing has banked', () => {
    expect(manualPips({ ...base, exitPrice: 1.102 })).toBeCloseTo(20, 6);
  });

  it('weights the close by the fraction still in the market', () => {
    // Two thirds already out at 12 pips; the last third closes at +20.
    // 12 + 20/3 = 18.67 — NOT 12 + 20.
    const got = manualPips({ ...base, targetsHit: 2, bankedPips: 12, exitPrice: 1.102 });
    expect(got).toBeCloseTo(12 + 20 / 3, 6);
  });

  it('carries the banked pips alone when everything is already out', () => {
    expect(manualPips({ ...base, targetsHit: 3, bankedPips: 31, exitPrice: 1.2 })).toBeCloseTo(31, 6);
  });

  it('reports a loss as a negative', () => {
    expect(manualPips({ ...base, exitPrice: 1.098 })).toBeCloseTo(-20, 6);
  });

  it('is null when the ticket is unusable', () => {
    expect(manualPips({ ...base, stop: 1.1, exitPrice: 1.102 })).toBeNull();
  });

  it('handles a short', () => {
    expect(manualPips({ ...base, direction: 'SHORT', stop: 1.101, exitPrice: 1.098 })).toBeCloseTo(20, 6);
  });

  it('quotes a yen pair in yen pips', () => {
    const got = manualPips({
      ...base,
      symbol: 'USD/JPY',
      entry: 155.0,
      stop: 154.8,
      exitPrice: 155.2,
    });
    expect(got).toBeCloseTo(20, 6);
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const run = URL_ ? describe : describe.skip;

run('closeByHand against PostgreSQL', () => {
  let pool;
  let restore;
  const env = { DATABASE_URL: URL_ };
  const migrationsDir = new URL('../db/migrations/', import.meta.url).pathname;

  /** The full insert shape — several Ichimoku columns are NOT NULL. */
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
    senkou_ahead_a: 1.1005,
    senkou_ahead_b: 1.0965,
    distance_pips: 2,
    range_pips: 75,
    cloud_pips: 10,
    entry_type: 'pullback',
    score: 4,
    checks_total: 4,
    checks: [{ label: 'Tenkan above Kijun', pass: true, detail: '1.1005 vs 1.0998', required: true }],
    direction: 'LONG',
    entry: 1.1,
    stop_loss: 1.099,
    take_profit: 1.103,
    targets: [1.101, 1.102, 1.103],
    stop_pips: 10,
    break_even: 1.101,
    break_even_stop: 1.1001,
    result: 'open',
    ...over,
  });

  beforeAll(async () => {
    pool = await createSchemaPool(URL_, 'test_admin');
    restore = setDriver(() => pgDriver(pool));
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && f !== '0008_wipe_signals.sql')
      .sort()
      .map((name) => ({ name, text: readFileSync(join(migrationsDir, name), 'utf8') }));
    await migrate(files, env);
  });

  afterAll(async () => {
    if (restore) setDriver(restore);
    resetClient();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('truncate signals, scanner_runs restart identity');
  });

  it('closes an open trade and records the pips', async () => {
    await recordSignals([row()], env);
    const out = await closeByHand({ id: row().id, result: 'tp1', exitPrice: 1.102 }, env);
    expect(out.ok).toBe(true);
    expect(out.resultPips).toBeCloseTo(20, 6);

    const [stored] = await recentSignals({}, env);
    expect(stored.result).toBe('tp1');
    expect(Number(stored.exit_price)).toBeCloseTo(1.102, 6);
    expect(Number(stored.result_pips)).toBeCloseTo(20, 6);
    expect(stored.bars_held).not.toBeNull();
  });

  /**
   * The refusal that protects the record.
   *
   * Once a target fills, the exit engine reports tp<n> whatever happens to
   * the remainder — a stop on the rest still reads tp1, never sl. Letting a
   * person write 'sl' on such a row would put a result in the table that
   * the rule itself could never produce.
   */
  it('refuses to record a stop-out on a trade that has banked a target', async () => {
    // Banked state arrives through advanceTrade, not the insert — the
    // columns are not part of recordSignals' shape.
    await recordSignals([row()], env);
    await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 12 }, env);
    const out = await closeByHand({ id: row().id, result: 'sl', exitPrice: 1.0 }, env);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('CONTRADICTS_FILLS');
    expect((await recentSignals({}, env))[0].result).toBe('open');
  });

  it('takes the entry and stop from the ROW, not from the caller', async () => {
    // A caller posting its own levels could write any pip figure it liked.
    await recordSignals([row()], env);
    const out = await closeByHand(
      { id: row().id, result: 'tp1', exitPrice: 1.102, entry: 0.5, stop: 0.4 },
      env,
    );
    expect(out.resultPips).toBeCloseTo(20, 6);
  });

  it('will not close a trade twice', async () => {
    await recordSignals([row()], env);
    expect((await closeByHand({ id: row().id, result: 'tp1', exitPrice: 1.102 }, env)).ok).toBe(true);
    const again = await closeByHand({ id: row().id, result: 'sl', exitPrice: 1.0 }, env);
    expect(again.ok).toBe(false);
    expect(again.error).toBe('NOT_OPEN');
    // And the first result stands.
    expect((await recentSignals({}, env))[0].result).toBe('tp1');
  });

  it('rejects an unknown outcome rather than writing it', async () => {
    await recordSignals([row()], env);
    const out = await closeByHand({ id: row().id, result: 'nofill', exitPrice: 1.1 }, env);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('BAD_RESULT');
    expect(MANUAL_RESULTS).not.toContain('nofill');
  });

  it('rejects a missing or nonsense price', async () => {
    await recordSignals([row()], env);
    for (const bad of [undefined, 0, -1, 'abc']) {
      const out = await closeByHand({ id: row().id, result: 'sl', exitPrice: bad }, env);
      expect(out.error, `price ${bad}`).toBe('BAD_PRICE');
    }
  });

  it("records 'expired' with no price at all", async () => {
    // "This system never saw how it ended" — inventing a number would be
    // worse than a null.
    await recordSignals([row()], env);
    const out = await closeByHand({ id: row().id, result: 'expired' }, env);
    expect(out.ok).toBe(true);
    const [stored] = await recentSignals({}, env);
    expect(stored.result).toBe('expired');
    expect(stored.exit_price).toBeNull();
    expect(stored.result_pips).toBeNull();
  });

  it('adds the banked pips to the fraction still running', async () => {
    await recordSignals([row()], env);
    await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 12 }, env);
    const out = await closeByHand({ id: row().id, result: 'tp2', exitPrice: 1.102 }, env);
    expect(out.resultPips).toBeCloseTo(12 + 20 / 3, 6);
  });

  it('says so, rather than throwing, for an id that is not open', async () => {
    const out = await closeByHand({ id: 'does-not-exist', result: 'sl', exitPrice: 1.1 }, env);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('NOT_OPEN');
  });
});
