/**
 * /api/ea at the HTTP boundary.
 *
 * eaFeed.test.mjs pins the payload. What is pinned here is the gate: that
 * an unauthenticated caller gets nothing and learns nothing, and that the
 * refusal is never cached — a 401 sitting in an edge cache would outlive
 * the moment a key was issued.
 */
import { describe, expect, it, vi } from 'vitest';

/** A res that records what a handler did to it. */
const makeRes = () => {
  const res = {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(b) {
      this.body = b;
    },
  };
  return res;
};

const load = async (env, openRows) => {
  vi.resetModules();
  vi.doMock('../server/db.mjs', () => ({
    isConfigured: () => true,
    openTrades: async () => openRows,
  }));
  const prev = process.env;
  process.env = { ...prev, ...env };
  const mod = await import('../api/ea.js');
  return { handler: mod.default, restore: () => (process.env = prev) };
};

const row = {
  id: 'ichimoku|EUR/USD|30M|1796218200',
  symbol: 'EUR/USD',
  direction: 'SHORT',
  entry: 1.0853,
  stop_loss: 1.08645,
  targets: [1.08415, 1.08301, 1.08186],
  targets_hit: 1,
  break_even_stop: 1.0852,
  break_even_at: 1796228126,
  bar_time: 1796218200,
};

describe('/api/ea', () => {
  it('serves the feed to a holder of a listed key', async () => {
    const { handler, restore } = await load({ EA_TOKENS: 'k1,k2' }, [row]);
    const res = makeRes();
    await handler({ method: 'GET', headers: { authorization: 'Bearer k2' } }, res);
    restore();

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.v).toBe(1);
    expect(body.open).toHaveLength(1);
    expect(body.open[0].pair).toBe('EURUSD');
    expect(body.open[0].hit).toBe(1);
  });

  /**
   * THE TEST THAT MATTERS MOST HERE.
   *
   * The first draft cached the success for ten seconds, reasoning that
   * every EA asks the identical question. But the response varies by
   * Authorization, and a shared cache keyed on the URL would serve that
   * cached feed to a caller with NO key — the whole gate defeated by a
   * header. If anyone ever reaches for that optimisation again, this fails.
   */
  it('never lets a cache hold the feed, because it varies by key', async () => {
    const { handler, restore } = await load({ EA_TOKENS: 'k1' }, [row]);
    const res = makeRes();
    await handler({ method: 'GET', headers: { authorization: 'Bearer k1' } }, res);
    restore();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('refuses an unlisted key, and says nothing about why', async () => {
    const { handler, restore } = await load({ EA_TOKENS: 'k1' }, [row]);
    const res = makeRes();
    await handler({ method: 'GET', headers: { authorization: 'Bearer wrong' } }, res);
    restore();

    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('EURUSD');
    // The same message a configured-but-wrong key gets, so an outsider
    // cannot tell a deployment with no keys from one with the wrong key.
    expect(JSON.parse(res.body).errorMessage).toBe('Not authorised.');
  });

  it('serves nobody when no keys are configured', async () => {
    const { handler, restore } = await load({ EA_TOKENS: '' }, [row]);
    const res = makeRes();
    await handler({ method: 'GET', headers: { authorization: 'Bearer k1' } }, res);
    restore();
    expect(res.statusCode).toBe(401);
  });

  /** A cached 401 would outlive the moment a key was issued. */
  it('never caches a refusal', async () => {
    const { handler, restore } = await load({ EA_TOKENS: 'k1' }, [row]);
    const res = makeRes();
    await handler({ method: 'GET', headers: {} }, res);
    restore();
    expect(res.statusCode).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is a read, and refuses anything else', async () => {
    const { handler, restore } = await load({ EA_TOKENS: 'k1' }, [row]);
    const res = makeRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer k1' } }, res);
    restore();
    expect(res.statusCode).toBe(405);
  });

  it('reports a database failure as a failure, not as an empty feed', async () => {
    vi.resetModules();
    vi.doMock('../server/db.mjs', () => ({
      isConfigured: () => true,
      openTrades: async () => {
        throw new Error('connection refused');
      },
    }));
    const prev = process.env;
    process.env = { ...prev, EA_TOKENS: 'k1' };
    const { default: handler } = await import('../api/ea.js');
    const res = makeRes();
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handler({ method: 'GET', headers: { authorization: 'Bearer k1' } }, res);
    warn.mockRestore();
    process.env = prev;

    // An empty `open` list means "close everything" to an EA. A 500 means
    // "ask again", which is the only safe thing to say when we do not know.
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).open).toBeUndefined();
  });
});
