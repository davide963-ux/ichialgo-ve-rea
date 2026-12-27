/**
 * End-to-end test of GET /api/td-rest/* through the real middleware, with
 * Twelve Data itself stubbed. Proves the failover the UI depends on:
 * a key that answers "out of credits" is retried on the next key, and the
 * caller sees a normal 200 payload.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMarketDataApi } from './api.mjs';

/**
 * Caching is OFF for these tests.
 *
 * They are about the key pool — rotation, penalties, what reaches upstream —
 * and a cache hit means nothing reaches upstream at all. Leaving it on would
 * make them pass or fail on request ORDER rather than on pool behaviour. The
 * cache has its own tests in responseCache.test.mjs.
 */
const ENV = {
  TWELVEDATA_API_KEYS: 'aaaa1111,bbbb2222,cccc3333',
  TWELVEDATA_WEBSITE_KEYS: '3', // all of them, so rotation has something to rotate
  TWELVEDATA_QUOTE_CACHE_MS: '0',
  TWELVEDATA_SERIES_CACHE_MS: '0',
};

/** Minimal ServerResponse stand-in. */
function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    setHeader: (k, v) => void (res.headers[k.toLowerCase()] = String(v)),
    end: (chunk) => {
      res.body = chunk ?? '';
      res.headersSent = true;
      res.done.resolve(res);
    },
  };
  res.done = Promise.withResolvers();
  return res;
}

function call(api, url) {
  const res = fakeRes();
  api.middleware({ url, method: 'GET', headers: {} }, res, () => res.end(''));
  return res.done.promise;
}

const OUT_OF_CREDITS = {
  status: 'error',
  code: 429,
  message: 'You have run out of API credits for the current minute.',
};

/** Records which apikey each call used, answering per key. */
function stubUpstream(answerFor) {
  const used = [];
  vi.stubGlobal('fetch', async (url, init) => {
    const key = String(init.headers.Authorization).replace('apikey ', '');
    used.push(key);
    const { status = 200, body } = answerFor(key, String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  return used;
}

afterEach(() => vi.unstubAllGlobals());

describe('GET /api/td-rest/quote with a key pool', () => {
  it('serves from the first key while it has credits', async () => {
    const used = stubUpstream(() => ({ body: { symbol: 'EUR/USD', close: '1.0850' } }));
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/quote?symbol=EUR/USD');

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).close).toBe('1.0850');
    expect(used).toEqual(['aaaa1111']);
    expect(res.headers['x-td-key-used']).toBe('1');
  });

  it('retries the same request on key #2 when key #1 is out of credits', async () => {
    const used = stubUpstream((key) =>
      key === 'aaaa1111' ? { body: OUT_OF_CREDITS } : { body: { symbol: 'EUR/USD', close: '1.0850' } },
    );
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/quote?symbol=EUR/USD');

    expect(used).toEqual(['aaaa1111', 'bbbb2222']);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).close).toBe('1.0850'); // the client never sees the 429
    expect(res.headers['x-td-key-used']).toBe('2');
  });

  it('skips a spent key on the NEXT request instead of retrying it', async () => {
    const used = stubUpstream((key) =>
      key === 'aaaa1111' ? { body: OUT_OF_CREDITS } : { body: { symbol: 'EUR/USD', close: '1.0850' } },
    );
    const api = createMarketDataApi(ENV);
    await call(api, '/api/td-rest/quote?symbol=EUR/USD');
    used.length = 0;
    await call(api, '/api/td-rest/quote?symbol=EUR/USD');

    expect(used).toEqual(['bbbb2222']); // key #1 is parked — no wasted round-trip
  });

  it('reports 429 with a pooled message only when every key is spent', async () => {
    stubUpstream(() => ({ body: OUT_OF_CREDITS }));
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/quote?symbol=EUR/USD');

    expect(res.statusCode).toBe(429);
    expect(JSON.parse(res.body).message).toMatch(/All 3 Twelve Data API keys are out of credits/);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.headers['x-td-keys-available']).toBe('0');
  });

  it('skips a rejected key and keeps serving from the rest', async () => {
    const used = stubUpstream((key) =>
      key === 'aaaa1111'
        ? { body: { status: 'error', code: 401, message: 'invalid apikey' } }
        : { body: { symbol: 'EUR/USD', close: '1.0850' } },
    );
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/quote?symbol=EUR/USD');

    expect(res.statusCode).toBe(200);
    expect(used).toEqual(['aaaa1111', 'bbbb2222']);
  });

  it('forwards a symbol error untouched instead of burning the pool', async () => {
    // A well-formed pair the provider happens not to carry. It gets past the
    // request guard, so the pool behaviour is what is under test: one attempt,
    // not one per key, because the next key would fail identically.
    const used = stubUpstream(() => ({
      status: 404,
      body: { status: 'error', code: 404, message: '**symbol** not found' },
    }));
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/quote?symbol=EUR/NOK');

    expect(used).toEqual(['aaaa1111']); // tried once, not three times
    expect(res.statusCode).toBe(404);
  });

  it('refuses a symbol that is not a currency pair without spending anything', async () => {
    // The proxy holds the keys, so an unsupported symbol must cost zero —
    // not one credit and an upstream round trip.
    const used = stubUpstream(() => ({ body: {} }));
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/quote?symbol=AAPL');

    expect(used).toEqual([]);
    expect(res.statusCode).toBe(400);
  });

  it('charges one credit per symbol so a 7-pair batch fits one key', async () => {
    stubUpstream(() => ({ body: {} }));
    const api = createMarketDataApi(ENV);
    await call(api, '/api/td-rest/quote?symbol=EUR/USD,GBP/USD,USD/JPY,AUD/USD,USD/CAD,USD/CHF,NZD/USD');
    const status = JSON.parse((await call(api, '/api/td-rest/_status')).body);

    expect(status.usedToday).toBe(7);
    expect(status.pool[0].usedThisMinute).toBe(7);
  });

  it('answers /_status without calling Twelve Data', async () => {
    const used = stubUpstream(() => ({ body: {} }));
    const api = createMarketDataApi(ENV);
    const res = await call(api, '/api/td-rest/_status');

    expect(used).toEqual([]);
    expect(JSON.parse(res.body)).toMatchObject({ keys: 3, perMinuteTotal: 24, perDayTotal: 2400 });
  });

  it('still says NOT_CONFIGURED when no key is set', async () => {
    const api = createMarketDataApi({});
    const res = await call(api, '/api/td-rest/_status');

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).error).toBe('NOT_CONFIGURED');
  });
});

/**
 * SHARED AT THE EDGE, FOR NO LONGER THAN A PAGE WOULD HAVE WAITED.
 *
 * Sharing is what stops every visitor paying for their own prices. It was
 * tried once before and showed a candle 9.6 minutes old, so what is asserted
 * here is mostly the limits: how long, that the two caches never add up, that
 * an expired copy is never served again, and that no error is ever shared.
 */
describe('cache headers', () => {
  const CACHING = {
    TWELVEDATA_API_KEYS: 'aaaa1111',
    TWELVEDATA_QUOTE_CACHE_MS: '55000',
    TWELVEDATA_SERIES_CACHE_MS: '115000',
  };

  const ok = (body = { close: '1.1' }) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

  afterEach(() => vi.restoreAllMocks());

  const sharedFor = (res) => Number(/s-maxage=(\d+)/.exec(res.headers['cache-control'])?.[1] ?? 0);

  it('shares a quote for under a minute and a candle for under two', async () => {
    vi.stubGlobal('fetch', ok());
    const api = createMarketDataApi({ TWELVEDATA_API_KEYS: 'aaaa1111' });
    const quote = await call(api, '/api/td-rest/quote?symbol=EUR/USD');
    const series = await call(api, '/api/td-rest/time_series?symbol=EUR/USD&interval=30min&outputsize=10');
    expect(sharedFor(quote)).toBe(55);
    expect(sharedFor(series)).toBe(115);
    for (const res of [quote, series]) {
      // The browser itself keeps nothing, and an expired copy is never reused.
      expect(res.headers['cache-control']).toContain('max-age=0');
      expect(res.headers['cache-control']).not.toContain('stale');
    }
  });

  it('gives the edge only what is left of a copy that already aged here', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', ok());
      const api = createMarketDataApi(CACHING);
      await call(api, '/api/td-rest/quote?symbol=EUR/USD');
      vi.advanceTimersByTime(40_000);
      const res = await call(api, '/api/td-rest/quote?symbol=EUR/USD');
      expect(res.headers['x-td-cache']).toBe('HIT');
      expect(sharedFor(res)).toBe(15);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never shares an error, including the ones that arrive inside a 200', async () => {
    for (const [status, body] of [
      [404, { code: 404, message: 'no such symbol' }],
      [200, { status: 'error', code: 404, message: 'no such symbol' }],
      [200, OUT_OF_CREDITS],
    ]) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));
      const api = createMarketDataApi(CACHING, { loadBackup: async () => [] });
      const res = await call(api, '/api/td-rest/quote?symbol=EUR/USD');
      expect(res.headers['cache-control'], JSON.stringify(body)).toBe('no-store');
    }
  });

  it('keeps the pool status uncacheable, because it is a live reading', async () => {
    const api = createMarketDataApi(CACHING);
    const res = await call(api, '/api/td-rest/_status');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  /**
   * The in-process cache stays, bounded by these TTLs. It never reaches a
   * browser, so it cannot make the board look stale beyond its window -
   * and the window for candles is now the client's own refresh interval.
   */
  it('holds a candle no longer than the browser would have waited anyway', async () => {
    const fetchMock = ok({ values: [] });
    vi.stubGlobal('fetch', fetchMock);
    const api = createMarketDataApi(CACHING);
    const url = '/api/td-rest/time_series?symbol=EUR/USD&interval=30min&outputsize=10';
    await call(api, url);
    const second = await call(api, url);
    // Served from memory, so the provider was asked once.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.headers['x-td-cache']).toBe('HIT');
  });

  it('defaults candles to two minutes, not the fifteen that showed on the chart', async () => {
    // Asserted by behaviour, not by reading the number back: at the old
    // 15-minute default the second call here would still be a HIT, and the
    // chart would be drawing a bar a quarter of an hour behind the market.
    vi.useFakeTimers();
    try {
      const fetchMock = ok({ values: [] });
      vi.stubGlobal('fetch', fetchMock);
      const api = createMarketDataApi({ TWELVEDATA_API_KEYS: 'aaaa1111' });
      const url = '/api/td-rest/time_series?symbol=EUR/USD&interval=30min&outputsize=10';

      await call(api, url);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Inside two minutes: still served from memory.
      vi.advanceTimersByTime(110_000);
      await call(api, url);
      expect(fetchMock, 'within the window it must not re-ask').toHaveBeenCalledTimes(1);

      // Past two minutes: asked again, so the chart gets a fresh bar.
      vi.advanceTimersByTime(20_000);
      await call(api, url);
      expect(fetchMock, 'past the window it must re-ask').toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults quotes to a minute, the browser\'s own poll interval', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = ok();
      vi.stubGlobal('fetch', fetchMock);
      const api = createMarketDataApi({ TWELVEDATA_API_KEYS: 'aaaa1111' });
      const url = '/api/td-rest/quote?symbol=EUR/USD';

      await call(api, url);
      vi.advanceTimersByTime(50_000);
      await call(api, url);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(20_000);
      await call(api, url);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Visitors must never be able to cost a signal. */
describe('the website and the scanner', () => {
  const SEVEN = { TWELVEDATA_API_KEYS: 'k1,k2,k3,k4,k5,k6,k7', TWELVEDATA_QUOTE_CACHE_MS: '0' };
  const url = '/api/td-rest/quote?symbol=EUR/USD,USD/JPY';

  it('spends only the last three of seven keys, even when all three refuse', async () => {
    const used = stubUpstream(() => ({ body: OUT_OF_CREDITS }));
    const api = createMarketDataApi(SEVEN, { loadBackup: async () => [] });
    const res = await call(api, url);
    expect(res.statusCode).toBe(429);
    expect(used).toEqual(['k5', 'k6', 'k7']);
  });

  it('shows the last scan when its keys are spent, and says so', async () => {
    stubUpstream(() => ({ body: OUT_OF_CREDITS }));
    const fetchedAt = Date.now() - 60_000;
    const api = createMarketDataApi(SEVEN, {
      loadBackup: async (symbols) => symbols.map((symbol) => ({ symbol, timeframe: '30M', candles: [[1, 1, 2, 0.5, 1.5]], fetchedAt })),
    });
    const res = await call(api, url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-td-cache']).toBe('BACKUP');
    expect(JSON.parse(res.body)['USD/JPY']).toMatchObject({ close: '1.5', delayed: true, last_quote_at: Math.floor(fetchedAt / 1000) });
  });

  it('never asks a page to pause for longer than a minute', async () => {
    stubUpstream(() => ({ body: { status: 'error', code: 429, message: 'You have run out of API credits for the day.' } }));
    const api = createMarketDataApi(SEVEN, { loadBackup: async () => [] });
    const res = await call(api, '/api/td-rest/time_series?symbol=EUR/USD&interval=4h&outputsize=10');
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('60');
  });

  it('reports the real error when the backup itself is broken', async () => {
    stubUpstream(() => ({ body: OUT_OF_CREDITS }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = createMarketDataApi(SEVEN, { loadBackup: async () => { throw new Error('db down'); } });
    expect((await call(api, url)).statusCode).toBe(429);
    vi.restoreAllMocks();
  });
});
