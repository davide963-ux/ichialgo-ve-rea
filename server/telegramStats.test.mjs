/**
 * /stats_daily and /stats_weekly against a real database.
 *
 * The parser and the wording are pinned in telegramBot.test.mjs. What is
 * pinned here is the ARITHMETIC: which trades fall in the window, what the
 * pips add to, and that the split reconciles — measured through the same
 * `buildPeriod` the admin results image runs, so the group and the picture
 * can never quote different numbers.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, recordSignals, resetClient, setDriver, closeTrade } from './db.mjs';
import { createSchemaPool, pgDriver } from './pgTestHarness.mjs';
import { answer, parseCommand } from './telegramBot.mjs';

const URL_ = process.env.TEST_DATABASE_URL;
const run = URL_ ? describe : describe.skip;

run('period stats through the bot', () => {
  let pool;
  let restore;
  const env = { DATABASE_URL: URL_ };
  const migrationsDir = new URL('../db/migrations/', import.meta.url).pathname;

  /** Wednesday 2026-12-02, 12:00 UTC — mid-week, so a week has room. */
  const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
  const DAY = 86_400;
  const midnight = Math.floor(Date.UTC(2026, 11, 2) / 1000);

  const row = (over = {}) => ({
    id: `ichimoku|EUR/USD|30M|${over.bar_time ?? 1_700_000_000}`,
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
    checks: [],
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

  /** Record a trade and close it at `exitAt` with `result` and `pips`. */
  const trade = async (id, { result, pips, exitAt, symbol = 'EUR/USD' }) => {
    await recordSignals([row({ id, symbol, bar_time: exitAt - 3600 })], env);
    await closeTrade(
      { id, result, exitPrice: 1.1, exitAt, barsHeld: 2, resultPips: pips, targetsHit: result.startsWith('tp') ? 1 : 0 },
      env,
    );
  };

  beforeAll(async () => {
    pool = await createSchemaPool(URL_, 'test_bot');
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
   * The running-trade rule, end to end: migration, the stored times, the
   * widened query and buildPeriod, through the actual bot reply.
   *
   * The times are written directly rather than by letting advanceTrade
   * stamp them, because that stamps with the server's real clock and these
   * windows are fixed dates — a test that only passes on the day it was
   * written is worse than none. That advanceTrade stamps the right slots,
   * once, is pinned in db.test.mjs.
   */
  describe('a trade that banked a target and is still running', () => {
    /** Record an OPEN trade and say when each of its targets banked. */
    const running = async (id, { hit, times, symbol = 'EUR/USD' }) => {
      await recordSignals([row({ id, symbol, bar_time: midnight - 7200 })], env);
      await pool.query('update signals set targets_hit = $2, target_times = $3::jsonb where id = $1', [
        id,
        hit,
        JSON.stringify(times),
      ]);
    };

    it('counts it and credits the day the target banked', async () => {
      // targets are 1.1010 / 1.1020 / 1.1030 from an entry of 1.1000:
      // TP1 is 10 pips.
      await running('live', { hit: 1, times: [midnight + 3600, null, null] });

      const t = (await answer('/stats_daily', { env, now: NOW })).text;
      expect(t).toContain('Trades: 1');
      expect(t).toContain('Pips: +10.0');
      expect(t).toContain('TP: 1');
      expect(t).toContain('SL: 0');
    });

    it('ignores one that has banked nothing', async () => {
      await running('live', { hit: 0, times: [null, null, null] });
      const t = (await answer('/stats_daily', { env, now: NOW })).text;
      expect(t).toContain('Trades: 0');
      expect(t).toContain('Nothing moved in this period.');
    });

    /**
     * The case the whole design turns on: pips spread across days, the
     * position counted once, and the days adding up to the week.
     */
    it('splits across days without counting the position twice', async () => {
      await running('live', { hit: 2, times: [midnight - DAY + 3600, midnight + 3600, null] });

      const yesterday = (await answer('/stats_daily', { env, now: NOW - DAY * 1000 })).text;
      expect(yesterday).toContain('Trades: 1'); // counted on its first bank
      expect(yesterday).toContain('Pips: +10.0'); // entry -> TP1

      const today = (await answer('/stats_daily', { env, now: NOW })).text;
      expect(today).toContain('Trades: 0'); // already counted yesterday
      expect(today).toContain('Pips: +10.0'); // TP1 -> TP2
      expect(today).toContain('From trades counted on an earlier day.');

      const week = (await answer('/stats_weekly', { env, now: NOW })).text;
      expect(week).toContain('Trades: 1'); // one position, not two
      expect(week).toContain('Pips: +20.0'); // and the days add up to it
    });
  });

  it('says so when nothing closed today', async () => {
    const t = (await answer('/stats_daily', { env, now: NOW })).text;
    expect(t).toContain('Trades: 0');
    expect(t).toContain('Nothing moved in this period.');
  });

  it('totals the day: count, pips and the split', async () => {
    await trade('a', { result: 'tp2', pips: 40, exitAt: midnight + 3600 });
    await trade('b', { result: 'sl', pips: -22, exitAt: midnight + 7200 });
    await trade('c', { result: 'be', pips: 1, exitAt: midnight + 10800 });
    await trade('d', { result: 'tp1', pips: 20, exitAt: midnight + 14400, symbol: 'USD/JPY' });

    const t = (await answer('/stats_daily', { env, now: NOW })).text;
    expect(t).toContain('Trades: 4');
    expect(t).toContain('Pips: +39.0'); // 40 - 22 + 1 + 20
    expect(t).toContain('TP: 2');
    expect(t).toContain('SL: 1');
    expect(t).toContain('BE: 1');
  });

  it('leaves out trades that closed on another day', async () => {
    await trade('today', { result: 'tp1', pips: 20, exitAt: midnight + 3600 });
    await trade('yesterday', { result: 'tp3', pips: 60, exitAt: midnight - 3600 });
    await trade('tomorrow', { result: 'tp3', pips: 60, exitAt: midnight + DAY + 60 });

    const t = (await answer('/stats_daily', { env, now: NOW })).text;
    expect(t).toContain('Trades: 1');
    expect(t).toContain('Pips: +20.0');
  });

  /**
   * NOW is Wednesday 2 Dec 2026, so "this week" is Monday the 30th through
   * the end of Wednesday — three days, not the last seven.
   *
   * What this replaced asserted the opposite: that a trade six days back
   * counted. Asked on a Wednesday that reached into the previous week,
   * which is not what anybody means by the weekly stats.
   */
  it('a week is the calendar week so far, not the last seven days', async () => {
    await trade('today-wed', { result: 'tp1', pips: 20, exitAt: midnight + 3600 });
    await trade('monday', { result: 'tp1', pips: 10, exitAt: midnight - 2 * DAY + 3600 });
    await trade('sunday-last-week', { result: 'tp3', pips: 99, exitAt: midnight - 3 * DAY + 3600 });
    await trade('six-days-back', { result: 'tp3', pips: 77, exitAt: midnight - 6 * DAY + 3600 });

    const t = (await answer('/stats_weekly', { env, now: NOW })).text;
    expect(t).toContain('WEEKLY STATS');
    // Monday and Wednesday only: the Sunday before is a different week.
    expect(t).toContain('Trades: 2');
    expect(t).toContain('Pips: +30.0');
    expect(t).not.toContain('99');
    expect(t).not.toContain('77');
  });

  describe('/monthly_stats', () => {
    const DEC_1 = Math.floor(Date.UTC(2026, 11, 1) / 1000);

    it('runs from the 1st, to the second, and no earlier', async () => {
      await trade('first-second', { result: 'tp1', pips: 20, exitAt: DEC_1 });
      await trade('today', { result: 'sl', pips: -5, exitAt: midnight + 3600 });
      await trade('last-of-november', { result: 'tp3', pips: 99, exitAt: DEC_1 - 1 });

      const out = await answer('/monthly_stats', { env, now: NOW });
      expect(out.text).toContain('MONTHLY STATS');
      expect(out.text).toContain('Trades: 2');
      expect(out.text).toContain('Pips: +15.0');
      expect(out.photo).toContain('period=month');
    });

    it('covers the whole of a past month when one is named', async () => {
      await trade('nov-early', { result: 'tp1', pips: 7, exitAt: DEC_1 - 29 * DAY });
      await trade('nov-last-second', { result: 'tp1', pips: 9, exitAt: DEC_1 - 1 });
      await trade('october', { result: 'tp3', pips: 99, exitAt: DEC_1 - 30 * DAY - 1 });
      await trade('december', { result: 'tp3', pips: 99, exitAt: DEC_1 });

      const { anchor } = parseCommand('/monthly_stats 2026-11', NOW);
      const t = (await answer('/monthly_stats', { env, now: NOW, anchor })).text;
      expect(t).toContain('Trades: 2');
      expect(t).toContain('Pips: +16.0');
    });

    it('equals its own days added up, with a running trade counted once', async () => {
      await recordSignals([row({ id: 'live', bar_time: DEC_1 - 7200 })], env);
      await pool.query('update signals set targets_hit = 2, target_times = $1::jsonb where id = $2', [
        JSON.stringify([DEC_1 + 3600, midnight + 3600, null]),
        'live',
      ]);
      await trade('other', { result: 'sl', pips: -8, exitAt: midnight + 7200 });

      const read = async (cmd, at) => {
        const { text } = await answer(cmd, { env, now: at });
        return [Number(/Trades: (\d+)/.exec(text)[1]), Number(/Pips: (.*)/.exec(text)[1].replace('\u2212', '-'))];
      };
      const days = [await read('/stats_daily', NOW - DAY * 1000), await read('/stats_daily', NOW)];
      const month = await read('/monthly_stats', NOW);
      expect(month).toEqual([days[0][0] + days[1][0], days[0][1] + days[1][1]]);
      expect(month).toEqual([2, 12]);
    });
  });

  /**
   * The bug this closes: the caption updated and the picture did not.
   * Telegram caches a photo by URL for ever, so the URL has to move when
   * the numbers move.
   */
  it('gives the photo a new URL once another trade closes', async () => {
    await trade('first', { result: 'tp1', pips: 20, exitAt: midnight + 3600 });
    const before = (await answer('/stats_daily', { env, now: NOW })).photo;
    expect(before).toMatch(/&v=/);

    await trade('second', { result: 'sl', pips: -22, exitAt: midnight + 7200 });
    const after = (await answer('/stats_daily', { env, now: NOW })).photo;

    expect(after).not.toBe(before);
    // Same day, same period: only the fingerprint moved.
    expect(after.replace(/&v=.*$/, '')).toBe(before.replace(/&v=.*$/, ''));
  });

  it('keeps the same photo URL when nothing has changed', async () => {
    await trade('only', { result: 'tp1', pips: 20, exitAt: midnight + 3600 });
    const a = (await answer('/stats_daily', { env, now: NOW })).photo;
    const b = (await answer('/stats_daily', { env, now: NOW })).photo;
    expect(a).toBe(b);
  });

  it('counts an expired trade without inventing pips for it', async () => {
    // It happened and was not measured, which is not the same as it not
    // having happened — so it is in the count and out of the total.
    await trade('measured', { result: 'tp1', pips: 20, exitAt: midnight + 3600 });
    await recordSignals([row({ id: 'gone', bar_time: midnight })], env);
    await closeTrade(
      { id: 'gone', result: 'expired', exitPrice: null, exitAt: midnight + 7200, barsHeld: null, resultPips: null },
      env,
    );

    const t = (await answer('/stats_daily', { env, now: NOW })).text;
    expect(t).toContain('Trades: 2');
    expect(t).toContain('Pips: +20.0');
    expect(t).toContain('Expired: 1');
  });

  it('still leaves open trades out entirely', async () => {
    await recordSignals([row({ id: 'running', bar_time: midnight })], env);
    const t = (await answer('/stats_daily', { env, now: NOW })).text;
    expect(t).toContain('Trades: 0');
  });

  it('is null for anything that is not one of the two commands', async () => {
    expect(await answer('/help', { env, now: NOW })).toBeNull();
  });
});
