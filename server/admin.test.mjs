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
import { advanceTrade, openTrades, recordSignals, resetClient, setDriver, migrate, recentSignals, signalStats } from './db.mjs';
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
    targets: [1.102, 1.104, 1.106],
  };

  /**
   * A trade is credited with the distance from entry to the level it
   * reached — never a fraction of it. A EUR/USD target 20 pips away that
   * banks is 20 pips, not 6.7 because a third of the position closed.
   */
  it('credits the full distance to the target reached', () => {
    expect(manualPips({ ...base, result: 'tp1', exitPrice: 1.102 })).toBeCloseTo(20, 6);
    expect(manualPips({ ...base, result: 'tp2', exitPrice: 1.104 })).toBeCloseTo(40, 6);
    expect(manualPips({ ...base, result: 'tp3', exitPrice: 1.106 })).toBeCloseTo(60, 6);
  });

  it("uses the target's STORED price, not the one typed in", () => {
    // Closing by hand usually means price reached a level the scanner did
    // not see. The level is the fact; the typed price is an approximation.
    expect(manualPips({ ...base, result: 'tp1', exitPrice: 1.1035 })).toBeCloseTo(20, 6);
  });

  it('credits a stop at the price typed, because no target was reached', () => {
    expect(manualPips({ ...base, result: 'sl', exitPrice: 1.099 })).toBeCloseTo(-10, 6);
  });

  it('credits a break-even close at the price typed', () => {
    expect(manualPips({ ...base, result: 'be', exitPrice: 1.1001 })).toBeCloseTo(1, 6);
  });

  it('falls back to the typed price on a row with no stored targets', () => {
    expect(manualPips({ ...base, targets: null, result: 'tp1', exitPrice: 1.102 })).toBeCloseTo(20, 6);
  });

  it('is null when the ticket is unusable', () => {
    expect(manualPips({ ...base, stop: 1.1, result: 'tp1', exitPrice: 1.102 })).toBeNull();
  });

  it('handles a short', () => {
    const short = { ...base, direction: 'SHORT', stop: 1.101, targets: [1.098, 1.096, 1.094] };
    expect(manualPips({ ...short, result: 'tp1', exitPrice: 1.098 })).toBeCloseTo(20, 6);
  });

  it('quotes a yen pair in yen pips', () => {
    const jpy = { symbol: 'USD/JPY', direction: 'LONG', entry: 155.0, stop: 154.8, targets: [155.2] };
    expect(manualPips({ ...jpy, result: 'tp1', exitPrice: 155.2 })).toBeCloseTo(20, 6);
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

  /**
   * Cutting a trade at a loss before the stop: the market turned and
   * waiting for the stop would hand back pips that are still there.
   */
  describe('a cut at a loss', () => {
    // The fixture is LONG from 1.1 with the stop at 1.099 — ten pips.
    it('stores it as a losing trade with its own smaller figure', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'loss', exitPrice: 1.0996 }, env);
      expect(out.ok).toBe(true);
      expect(out.result).toBe('sl'); // it IS a losing trade
      expect(out.targetsHit).toBe(0);
      expect(out.resultPips).toBeCloseTo(-4, 6); // not the stop's -10
    });

    it('reads back from the table as an ordinary stop, with no mark of a hand', async () => {
      await recordSignals([row()], env);
      await closeByHand({ id: row().id, result: 'loss', exitPrice: 1.0996 }, env);
      const [stored] = await recentSignals(10, env);
      expect(stored.result).toBe('sl');
      expect(Number(stored.result_pips)).toBeCloseTo(-4, 6);
      expect(JSON.stringify(stored)).not.toMatch(/manual|by hand|loss'/i);
    });

    it('refuses a price that is in profit', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'loss', exitPrice: 1.1005 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('NOT_AT_A_LOSS');
    });

    it('refuses a price exactly at entry', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'loss', exitPrice: 1.1 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('NOT_AT_A_LOSS');
    });

    /** At or past the stop is a stop, which records the stop's own price. */
    it('refuses a price at or beyond the stop', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'loss', exitPrice: 1.0985 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('REACHED_STOP');
    });

    /** Once a target banks, the exit rule reports tp<n> whatever follows. */
    it('refuses it on a trade that already banked a target', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 10, at: 1 }, env);
      const out = await closeByHand({ id: row().id, result: 'loss', exitPrice: 1.0996 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('CONTRADICTS_FILLS');
    });
  });

  it('closes an open trade and records the pips', async () => {
    await recordSignals([row()], env);
    const out = await closeByHand({ id: row().id, result: 'tp1', exitPrice: 1.102 }, env);
    expect(out.ok).toBe(true);
    // TP1 of [1.101, 1.102, 1.103] is 10 pips from an entry of 1.1.
    expect(out.resultPips).toBeCloseTo(10, 6);

    const [stored] = await recentSignals({}, env);
    expect(stored.result).toBe('tp1');
    // The typed price is still stored as where you got out...
    expect(Number(stored.exit_price)).toBeCloseTo(1.102, 6);
    // ...while the credit is the distance to the LEVEL.
    expect(Number(stored.result_pips)).toBeCloseTo(10, 6);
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
    expect(out.resultPips).toBeCloseTo(10, 6);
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

  it('credits the target reached, not a fraction of the position', async () => {
    // row()'s targets are [1.101, 1.102, 1.103] from an entry of 1.1, so
    // TP2 is 20 pips away. The old weighting reported 18.67 for this.
    await recordSignals([row()], env);
    await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 20 }, env);
    const out = await closeByHand({ id: row().id, result: 'tp2', exitPrice: 1.102 }, env);
    expect(out.resultPips).toBeCloseTo(20, 6);
  });

  /**
   * The discretionary profit-take. row() enters at 1.1 with targets
   * [1.101, 1.102, 1.103] — TP1 is 10 pips out — so 1.1006 is 6 pips: in
   * profit and short of the level, which is the shape of the real case
   * (TP1 at 55, price stalls at 35).
   */
  describe("closing in profit at a price of one's own", () => {
    it('credits the price typed, not the target it never reached', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1006 }, env);
      expect(out.ok).toBe(true);
      expect(out.resultPips).toBeCloseTo(6, 6);
    });

    it('counts as a win, and carries no mark of having been done by hand', async () => {
      await recordSignals([row()], env);
      await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1006 }, env);

      const [stored] = await recentSignals({}, env);
      // Stored as an ordinary tp1: every count, filter and image reads it as
      // the win it is without having to learn a new result.
      expect(stored.result).toBe('tp1');
      expect(Number(stored.targets_hit)).toBe(1);
      expect(Number(stored.result_pips)).toBeCloseTo(6, 6);
      expect(Number(stored.exit_price)).toBeCloseTo(1.1006, 6);
    });

    it('is a win in the statistics', async () => {
      await recordSignals([row()], env);
      await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1006 }, env);
      const [st] = await signalStats(env);
      expect(Number(st.tp)).toBe(1);
      expect(Number(st.sl)).toBe(0);
      expect(Number(st.net_pips)).toBeCloseTo(6, 6);
    });

    it('refuses a price that is not in profit', async () => {
      await recordSignals([row()], env);
      // 1.0994 is BELOW the entry on a long: that is a loss, not a take.
      const out = await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.0994 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('NOT_IN_PROFIT');
      // And the trade is left open rather than half-written.
      expect((await openTrades(env)).length).toBe(1);
    });

    it('refuses the entry price itself, which is a scratch and not a profit', async () => {
      await recordSignals([row()], env);
      expect((await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1 }, env)).error).toBe(
        'NOT_IN_PROFIT',
      );
    });

    /**
     * Past the level, the stored target IS the exact figure the scanner
     * would have written. Taking the typed price there would record a worse
     * number than the truth and call it the result.
     */
    it('refuses a price at or beyond the next target, and says which to use', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1015 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('REACHED_TARGET');
      expect(out.errorMessage).toContain('tp1');
    });

    it('lets the remainder of a part-banked trade be taken off early', async () => {
      // TP1 (10 pips) is banked and TP2 sits at 20. Price stalls at 14.
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 10 }, env);
      const out = await closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1014 }, env);
      expect(out.ok).toBe(true);
      expect(out.resultPips).toBeCloseTo(14, 6);
      // Still a tp1: it reached one target, and the rest was taken by hand.
      expect(out.targetsHit).toBe(1);
      expect((await recentSignals({}, env))[0].result).toBe('tp1');
    });

    it('reads a short the right way round', async () => {
      // Mirror of row(): a short from 1.1 with targets below it.
      const short = { ...row(), id: 'short', direction: 'SHORT', entry: 1.1, stop_loss: 1.101,
        targets: [1.099, 1.098, 1.097], take_profit: 1.097, break_even: null, break_even_stop: null };
      await recordSignals([short], env);
      // Below the entry is PROFIT on a short.
      const out = await closeByHand({ id: 'short', result: 'profit', exitPrice: 1.0994 }, env);
      expect(out.ok).toBe(true);
      expect(out.resultPips).toBeCloseTo(6, 6);
      // And above it is not.
      await recordSignals([{ ...short, id: 'short2' }], env);
      expect((await closeByHand({ id: 'short2', result: 'profit', exitPrice: 1.1006 }, env)).error).toBe(
        'NOT_IN_PROFIT',
      );
    });
  });

  describe('telling the group about it', () => {
    /** Captures Telegram sends; the DB calls go through the pg harness. */
    const withTelegram = async (fn, { failing = false } = {}) => {
      const sent = [];
      const real = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).startsWith('https://api.telegram.org/')) {
          if (failing) throw new Error('ENOTFOUND');
          sent.push(JSON.parse(init.body).text);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return real(url, init);
      };
      try {
        return { out: await fn({ ...env, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }), sent };
      } finally {
        globalThis.fetch = real;
      }
    };

    /**
     * A profit-take must NOT claim a level.
     *
     * The group was given TP1 as a published number. "TP1 banked" beside a
     * smaller pip figure is a mismatch any reader can check in one glance,
     * and the whole value of these messages is that they can be trusted
     * without checking. The stored row still says tp1 and still carries no
     * mark of a human — only the wording of this one message differs.
     */
    it('announces a profit-take as closed in profit, not as a target banked', async () => {
      await recordSignals([row()], env);
      const { out, sent } = await withTelegram((e) =>
        closeByHand({ id: row().id, result: 'profit', exitPrice: 1.1006 }, e),
      );

      expect(out.ok).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('TRADE CLOSED — WIN');
      expect(sent[0]).toContain('closed in profit');
      expect(sent[0]).toContain('+6.0 pips');
      // The published level is not claimed.
      expect(sent[0]).not.toContain('TP1 banked');
    });

    /**
     * THE CASE THIS WAS ASKED FOR.
     *
     * The page shows TP1 because that is as far as the scanner saw it get.
     * You close it by hand at TP2. The row must end up saying two targets,
     * and the group must hear "TP2 banked" — not TP1, and not silence.
     */
    it('fires TP2 banked when a trade recorded at TP1 is closed at TP2', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 1, bankedPips: 10 }, env);

      const { out, sent } = await withTelegram((e) =>
        closeByHand({ id: row().id, result: 'tp2', exitPrice: 1.102 }, e),
      );

      expect(out.ok).toBe(true);
      expect(out.targetsHit).toBe(2);
      expect(out.notified).toMatchObject({ enabled: true, sent: 1, failed: 0 });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('TP2 banked');
      expect(sent[0]).toContain('EUR/USD');

      // And the row agrees with the message.
      const [stored] = await recentSignals({}, env);
      expect(stored.result).toBe('tp2');
      expect(Number(stored.targets_hit)).toBe(2);
      // TP2 of [1.101, 1.102, 1.103] from 1.1 is 20 pips.
      expect(Number(stored.result_pips)).toBeCloseTo(20, 6);
    });

    it('announces a stop-out too', async () => {
      await recordSignals([row()], env);
      const { sent } = await withTelegram((e) =>
        closeByHand({ id: row().id, result: 'sl', exitPrice: 1.099 }, e),
      );
      expect(sent[0]).toContain('STOP LOSS');
    });

    /**
     * A row that says it reached two targets cannot be closed as having
     * reached one: that would record less than the history already knows.
     */
    it('refuses to record fewer targets than the trade already reached', async () => {
      await recordSignals([row()], env);
      await advanceTrade({ id: row().id, targetsHit: 2, bankedPips: 20 }, env);
      const out = await closeByHand({ id: row().id, result: 'tp1', exitPrice: 1.101 }, env);
      expect(out.ok).toBe(false);
      expect(out.error).toBe('BACKWARDS');
      expect((await recentSignals({}, env))[0].result).toBe('open');
    });

    it('still closes the trade when the notifier is dead', async () => {
      // The row is the product; the message is a courtesy.
      await recordSignals([row()], env);
      const { out } = await withTelegram(
        (e) => closeByHand({ id: row().id, result: 'tp1', exitPrice: 1.101 }, e),
        { failing: true },
      );
      expect(out.ok).toBe(true);
      expect(out.notified.failed).toBe(1);
      expect((await recentSignals({}, env))[0].result).toBe('tp1');
    });

    it('says nothing when no notifier is configured', async () => {
      await recordSignals([row()], env);
      const out = await closeByHand({ id: row().id, result: 'tp1', exitPrice: 1.101 }, env);
      expect(out.ok).toBe(true);
      expect(out.notified).toMatchObject({ enabled: false, sent: 0 });
    });
  });

  it('says so, rather than throwing, for an id that is not open', async () => {
    const out = await closeByHand({ id: 'does-not-exist', result: 'sl', exitPrice: 1.1 }, env);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('NOT_OPEN');
  });
});
