import { describe, expect, it } from 'vitest';
import { backupBody, MAX_BACKUP_AGE_MS } from './priceBackup.mjs';
import { parseTdSeries } from './strategy.bundle.mjs';

const OPEN = Date.UTC(2026, 11, 16, 12, 0); // a Wednesday
const SHUT = Date.UTC(2026, 11, 19, 12, 0); // a Saturday
const T = OPEN / 1000 - 3600;
const candles = [
  [T, 1.1, 1.2, 1.0, 1.15],
  [T + 1800, 1.15, 1.25, 1.1, 1.2],
];
const from = (fetchedAt, only) => async (symbols) =>
  symbols.filter((s) => !only || only.includes(s)).map((symbol) => ({ symbol, timeframe: '30M', candles, fetchedAt }));
const ask = (path, now, load) => backupBody(path, {}, { now, load });
const SERIES = '/time_series?symbol=EUR/USD&interval=30min&outputsize=300&order=asc&timezone=UTC';

describe('backupBody', () => {
  it('returns candles the ordinary parser reads back unchanged', async () => {
    const parsed = parseTdSeries(await ask(SERIES, OPEN, from(OPEN)), 'EUR/USD');
    expect(parsed.map((c) => [c.time, c.open, c.high, c.low, c.close])).toEqual(candles);
  });

  it('honours the order and size asked for', async () => {
    const body = await ask('/time_series?symbol=EUR/USD&interval=30min&outputsize=1', OPEN, from(OPEN));
    expect(body.values).toHaveLength(1);
    expect(body.values[0].close).toBe('1.2');
  });

  it('builds the default 1H chart from the 30M candles, dropping a half first bar', async () => {
    const body = await ask(SERIES.replace('30min', '1h'), OPEN, from(OPEN));
    expect(parseTdSeries(body, 'EUR/USD').map((c) => [c.time, c.open, c.high, c.low, c.close])).toEqual([[T, 1.1, 1.25, 1.0, 1.2]]);
    const midHour = async () => [{ symbol: 'EUR/USD', timeframe: '30M', candles: [[T - 1800, 9, 9, 9, 9], ...candles], fetchedAt: OPEN }];
    expect((await ask(SERIES.replace('30min', '1h'), OPEN, midHour)).values).toHaveLength(1);
  });

  it('never passes them off as a timeframe they cannot draw', async () => {
    for (const interval of ['15min', '4h', '1day']) expect(await ask(SERIES.replace('30min', interval), OPEN, from(OPEN)), interval).toBeNull();
  });

  it('gives one quote bare and several keyed, as Twelve Data does, with no invented daily change', async () => {
    const one = await ask('/quote?symbol=EUR/USD', OPEN, from(OPEN));
    expect(one).toMatchObject({ symbol: 'EUR/USD', close: '1.2', delayed: true, is_market_open: true });
    expect(one).not.toHaveProperty('percent_change');
    expect(Object.keys(await ask('/quote?symbol=EUR/USD,USD/JPY', OPEN, from(OPEN)))).toEqual(['EUR/USD', 'USD/JPY']);
  });

  it('refuses an old copy while the market is open, and shows it once it is shut', async () => {
    const old = OPEN - MAX_BACKUP_AGE_MS - 1;
    expect(await ask('/quote?symbol=EUR/USD', OPEN, from(old))).toBeNull();
    expect(await ask('/quote?symbol=EUR/USD', SHUT, from(old))).toMatchObject({ is_market_open: false });
  });

  it('answers for every pair or for none', async () => {
    expect(await ask('/quote?symbol=EUR/USD,USD/JPY', OPEN, from(OPEN, ['EUR/USD']))).toBeNull();
  });
});
