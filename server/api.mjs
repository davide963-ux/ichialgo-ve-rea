/**
 * Ichialgo market-data proxy (read-only).
 *
 * Used by BOTH the Vite dev/preview server (vite.config.ts) and the production
 * server (server/index.mjs), so every environment behaves the same.
 *
 * WHY:
 *  1. The API keys never reach the browser. They are read from .env (no VITE_
 *     prefix) and injected here, server-side.
 *  2. The proxy forwards ONLY an explicit allowlist of GET endpoints. Anything
 *     else is rejected with 403/405.
 *
 *   browser path                          upstream
 *   GET /api/td-rest/quote             →  https://api.twelvedata.com/quote
 *   GET /api/td-rest/time_series       →  https://api.twelvedata.com/time_series
 *   GET /api/td-rest/_status           →  local key-pool report (no upstream call)
 *   GET /api/yahoo-chart?symbol=EURUSD=X →  https://query1.finance.yahoo.com/v8/finance/chart/…
 *
 * Two things sit in front of every upstream call, and both exist because the
 * proxy holds the API keys and therefore spends real money:
 *
 *   validateTdRequest  refuses symbols that are not currency pairs, caps the
 *                      batch size and clamps outputsize, so the proxy cannot
 *                      be used as somebody else's free API key.
 *   responseCache      serves repeats from memory, so N tabs asking for the
 *                      same quote cost one credit rather than N.
 *
 * Twelve Data requests are NOT proxied blindly: they go through a key pool
 * (server/twelveDataKeyPool.mjs) that fails over to the next API key when one
 * runs out of credits. That needs the response BODY (Twelve Data reports
 * "out of credits" with HTTP 200 + {status:"error",code:429}), which a stream
 * proxy cannot inspect — hence the explicit fetch below.
 */
import { TwelveDataKeyPool, classifyResponse, readApiKeys, websiteKeys } from './twelveDataKeyPool.mjs';
import { createResponseCache } from './responseCache.mjs';
import { validateTdRequest } from './tdValidate.mjs';
import { YAHOO_REST_DEFAULT, YAHOO_UA, yahooUpstreamPath } from './yahoo.mjs';

const TD_MISSING =
  'Set TWELVEDATA_API_KEY (or TWELVEDATA_API_KEYS with several comma-separated keys) in .env, then restart the server.';

/**
 * ONE COPY FOR EVERY VISITOR, AND NEVER AN OLD ONE.
 *
 * Without sharing, each open tab paid for its own prices: 7 credits a minute
 * per person. `s-maxage` lets Vercel's CDN hand everyone near one region the
 * same copy, so the cost follows the clock instead of the audience.
 *
 * This was tried once before and removed, because the chart showed a bar 9.6
 * minutes old. Two things did that, and neither is here:
 *
 *  - Candles were kept for 15 minutes. Now it is just under two, which is how
 *    often a page asks anyway.
 *  - `stale-while-revalidate` served the expired copy again. Not used.
 *
 * And the two caches must not add up: a copy that sat 50 seconds in this
 * process may stay at the edge only for what is left of its life. That is
 * what the age is for. Errors are never shared.
 */
function shareFor(res, ttlMs, ageMs = 0) {
  const seconds = Math.floor((ttlMs - ageMs) / 1000);
  res.setHeader('Cache-Control', seconds >= 1 ? `public, max-age=0, s-maxage=${seconds}` : 'no-store');
}

/** Backup prices are held briefly, so live ones return as soon as a key frees up. */
const BACKUP_SHARE_MS = 30_000;

function sendJson(res, status, body, shareMs = 0) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  shareFor(res, shareMs);
  res.end(JSON.stringify(body));
}

/**
 * Credits a Twelve Data request will cost: 1 per symbol on /quote, 1 on
 * /time_series. Used to skip a key that cannot pay for the whole batch.
 */
function estimateCredits(path) {
  const query = path.includes('?') ? path.slice(path.indexOf('?') + 1) : '';
  const symbol = new URLSearchParams(query).get('symbol') || '';
  if (!path.startsWith('/quote')) return 1;
  const n = symbol.split(',').filter((s) => s.trim()).length;
  return Math.max(1, n);
}

/** Diagnostics for the browser/devtools. Never exposes key material. */
function setPoolHeaders(res, pool, usedIndex) {
  if (res.headersSent) return;
  const snap = pool.snapshot();
  res.setHeader('X-TD-Keys-Total', String(snap.keys));
  res.setHeader('X-TD-Keys-Available', String(snap.available));
  res.setHeader('X-TD-Credits-Used-Today', String(snap.usedToday));
  if (usedIndex !== undefined) res.setHeader('X-TD-Key-Used', String(usedIndex + 1));
}

export function readConfig(env) {
  return {
    twelvedata: {
      /** Failover order. One key per Twelve Data account — see .env.example. */
      keys: readApiKeys(env),
      /**
       * Free Basic plan limits, PER KEY. 0 = no daily cap (paid plans).
       * The VITE_-prefixed spelling is the one the browser meter already uses,
       * so a single .env entry configures both sides.
       */
      creditsPerMinute: Math.max(1, Number(env.TWELVEDATA_CREDITS_PER_MINUTE ?? env.VITE_TWELVEDATA_CREDITS_PER_MINUTE ?? 8) || 8),
      creditsPerDay: Math.max(0, Number(env.TWELVEDATA_CREDITS_PER_DAY ?? env.VITE_TWELVEDATA_CREDITS_PER_DAY ?? 800) || 0),
      // Override exists for local testing against a mock server only.
      rest: (env.TWELVEDATA_REST_URL || 'https://api.twelvedata.com').trim(),
      /**
       * How long a successful response may be reused. Set either to 0 to
       * disable caching for that shape — useful when debugging a data issue,
       * expensive to leave off.
       */
      /**
       * Quotes. Just under a minute, the browser's own poll interval, so a
       * lone viewer gets a fresh reading every time. At exactly a minute the
       * next poll lands on the edge of expiry and can be handed the same
       * price twice.
       */
      quoteCacheMs: Math.max(0, Number(env.TWELVEDATA_QUOTE_CACHE_MS ?? 55_000) || 0),
      /**
       * Candles. Was fifteen minutes, on the reasoning that a closed bar
       * never changes — true, but the NEWEST bar is still forming and it is
       * the one the chart is drawing. Fifteen minutes of it meant the chart
       * showed a price the market had left behind.
       *
       * Just under two minutes instead, which is the client's own
       * candleRefreshMs, so the server never holds a bar longer than the
       * browser would have waited anyway and the cache costs no freshness
       * at all relative to what is actually asked for.
       */
      seriesCacheMs: Math.max(0, Number(env.TWELVEDATA_SERIES_CACHE_MS ?? 115_000) || 0),
    },
    yahoo: {
      // Override exists for local testing against a mock server only.
      rest: (env.YAHOO_REST_URL || YAHOO_REST_DEFAULT).trim(),
      /**
       * Yahoo costs no credits, so this TTL is not about money — it is about
       * asking an unofficial endpoint as little as possible. 0 disables it.
       */
      cacheMs: Math.max(0, Number(env.YAHOO_CACHE_MS ?? 900_000) || 0),
    },
  };
}

export function createMarketDataApi(env = process.env, { loadBackup } = {}) {
  const cfg = readConfig(env);

  // The website's own keys. The scanner reads cfg.twelvedata.keys itself.
  const tdPool = new TwelveDataKeyPool({
    keys: websiteKeys(cfg.twelvedata.keys, env),
    perMinute: cfg.twelvedata.creditsPerMinute,
    perDay: cfg.twelvedata.creditsPerDay,
  });

  const tdCache = createResponseCache({
    quoteTtlMs: cfg.twelvedata.quoteCacheMs,
    seriesTtlMs: cfg.twelvedata.seriesCacheMs,
  });

  /**
   * Yahoo gets its own cache rather than sharing Twelve Data's. Everything it
   * serves is candles, so one TTL covers both shapes, and keeping the two
   * apart means neither provider's keys or statistics can be confused for the
   * other's.
   */
  const yahooCache = createResponseCache({
    quoteTtlMs: cfg.yahoo.cacheMs,
    seriesTtlMs: cfg.yahoo.cacheMs,
  });

  const tdTtlFor = (path) => (path.startsWith('/quote') ? cfg.twelvedata.quoteCacheMs : cfg.twelvedata.seriesCacheMs);

  /** The last scan's prices, or null. A broken backup must not hide the real error. */
  async function backupFor(path) {
    try {
      const { backupBody } = await import('./priceBackup.mjs');
      return await backupBody(path, env, loadBackup ? { load: loadBackup } : {});
    } catch (err) {
      console.error(`price backup: ${err?.message || err}`);
      return null;
    }
  }

  /**
   * Twelve Data with key failover.
   *
   *   request ──▶ acquire() ──┬── key #1 has credits ──▶ fetch ──┬── ok ──────▶ forward body
   *                           │                                  ├── 429/credits ─┐
   *                           │                                  └── 401/403 ─────┤ park key,
   *                           ├── #1 spent ─▶ key #2 ─▶ fetch ─▶ …                │ next key
   *                           └── every key spent ─▶ the last scan's prices ◀─────┘
   *                                                  └─ none ─▶ 429 {message: "all N keys…"}
   *
   * Non-credit errors (bad symbol, upstream 500) are forwarded untouched — they
   * would fail the same way on every key, so rotating would only burn credits.
   */
  async function tdRest(req, res) {
    const rawPath = req.url || '/';

    // ── Guard ──────────────────────────────────────────────────────────────
    // Before a single credit is committed: is this a request we are willing
    // to pay for? Rejections are 400, not 403 — the caller asked for
    // something unsupported, they were not denied access to something real.
    const check = validateTdRequest(rawPath);
    if (!check.ok) {
      return sendJson(res, 400, { status: 'error', code: 400, message: check.error, errorMessage: check.error });
    }
    const path = check.path;
    const cost = estimateCredits(path);

    // ── Cache ──────────────────────────────────────────────────────────────
    // `serve` returns a cached payload, joins a request already upstream, or
    // runs the key-pool loop below exactly once.
    const tried = [];
    const { payload, cached, ageMs } = await tdCache.serve(path, async () => {
      for (let attempt = 0; attempt < tdPool.size; attempt++) {
        const lease = tdPool.acquire(cost);
        if (!lease) break;
        tdPool.spend(lease.index, cost);
        tried.push(lease.label);

        let upstream;
        let text;
        try {
          upstream = await fetch(`${cfg.twelvedata.rest}${path}`, {
            headers: { Accept: 'application/json', Authorization: `apikey ${lease.apiKey}` },
            signal: AbortSignal.timeout(15_000),
          });
          text = await upstream.text();
        } catch (err) {
          // Network/timeout: not a credit problem, so do not rotate keys.
          return {
            cacheable: false,
            payload: { kind: 'error', status: 502, body: { errorMessage: `Provider unreachable (${err.code || err.message})` } },
          };
        }

        let body = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          /* non-JSON upstream body — forwarded as-is below */
        }
        const verdict = classifyResponse(upstream.status, body);
        const message = body && typeof body.message === 'string' ? body.message : '';

        if (verdict === 'exhausted' || verdict === 'auth') {
          tdPool.penalize(lease.index, verdict, message);
          continue; // …next key
        }

        tdPool.reportSuccess(lease.index);
        return {
          // Only a genuinely good response is worth reusing. Caching an error
          // would turn one bad minute into a whole TTL of bad minutes, and an
          // error is precisely what a caller should be free to retry.
          cacheable: upstream.ok && verdict === 'ok',
          payload: {
            kind: 'upstream',
            status: upstream.status,
            contentType: upstream.headers.get('content-type') || 'application/json; charset=utf-8',
            text,
            keyIndex: lease.index,
            // Twelve Data reports errors inside a 200, so status is not enough.
            shareable: upstream.ok && verdict === 'ok',
          },
        };
      }

      const backup = await backupFor(path);
      if (backup) return { cacheable: false, payload: { kind: 'backup', body: backup } };

      const snapshot = tdPool.snapshot();
      return {
        cacheable: false,
        payload: {
          kind: 'exhausted',
          retryAfterMs: snapshot.retryAfterMs ?? 60_000,
          body: {
            status: 'error',
            code: 429,
            // Shown verbatim in the app's status banner.
            message:
              tdPool.size === 1
                ? 'Twelve Data credit limit reached on the only configured API key. Add TWELVEDATA_API_KEYS with more keys to extend the budget.'
                : `All ${tdPool.size} Twelve Data API keys are out of credits (${snapshot.usedToday} credits used today).`,
            errorMessage: `Twelve Data key pool exhausted after trying: ${tried.join(', ') || 'no usable key'}.`,
          },
        },
      };
    });

    if (res.headersSent) return;

    if (payload.kind === 'error') return sendJson(res, payload.status, payload.body);

    if (payload.kind === 'exhausted') {
      setPoolHeaders(res, tdPool);
      // At most a minute, even when the keys are out until midnight. The page
      // pauses everything for this long, and one refused chart must not stop
      // prices the backup can still serve. Asking again costs no credits.
      res.setHeader('Retry-After', String(Math.min(60, Math.ceil(payload.retryAfterMs / 1000))));
      return sendJson(res, 429, payload.body);
    }

    if (payload.kind === 'backup') {
      setPoolHeaders(res, tdPool);
      res.setHeader('X-TD-Cache', 'BACKUP');
      return sendJson(res, 200, payload.body, BACKUP_SHARE_MS);
    }

    const good = payload.status >= 200 && payload.status < 300 && payload.shareable;
    res.statusCode = payload.status;
    res.setHeader('Content-Type', payload.contentType);
    shareFor(res, good ? tdTtlFor(path) : 0, ageMs);
    // Visible in devtools, so a credit question can be answered by looking
    // rather than guessing: HIT means this response cost nothing.
    res.setHeader('X-TD-Cache', cached ? 'HIT' : 'MISS');
    setPoolHeaders(res, tdPool, payload.keyIndex);
    return res.end(payload.text);
  }

  /**
   * Yahoo chart: no credentials, no credits — a user-agent and a pass-through.
   *
   * The path reaching here was rebuilt by yahooUpstreamPath() from validated
   * parts, so there is nothing further to check. It goes through a cache for
   * the same reason everything else does, except the currency saved is the
   * endpoint's patience rather than credits.
   */
  async function yahooChart(req, res) {
    const path = req.url || '/';

    const { payload, cached } = await yahooCache.serve(path, async () => {
      let upstream;
      let text;
      try {
        upstream = await fetch(`${cfg.yahoo.rest}${path}`, {
          headers: { Accept: 'application/json', 'User-Agent': YAHOO_UA },
          signal: AbortSignal.timeout(15_000),
        });
        text = await upstream.text();
      } catch (err) {
        return {
          cacheable: false,
          payload: { kind: 'error', status: 502, body: { errorMessage: `Provider unreachable (${err.code || err.message})` } },
        };
      }
      return {
        // A 429 here is the datacenter-IP block this endpoint is known for.
        // Never cached: the client's circuit breaker is what handles it, and
        // caching the refusal would outlive the block itself.
        cacheable: upstream.ok,
        payload: {
          kind: 'upstream',
          status: upstream.status,
          contentType: upstream.headers.get('content-type') || 'application/json; charset=utf-8',
          text,
        },
      };
    });

    if (res.headersSent) return;
    if (payload.kind === 'error') return sendJson(res, payload.status, payload.body);

    res.statusCode = payload.status;
    res.setHeader('Content-Type', payload.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Yahoo-Cache', cached ? 'HIT' : 'MISS');
    return res.end(payload.text);
  }

  function tdStatus(_req, res) {
    // Cache stats ride along with the key pool: "how many credits am I
    // spending" and "how many requests never cost one" are the same question.
    return sendJson(res, 200, { ...tdPool.snapshot(), cache: tdCache.stats(), yahooCache: yahooCache.stats() });
  }

  // Every route is a GET. Signals are written by the scanner, server-side, so
  // this proxy reads and never writes.
  const routes = [
    {
      re: /^\/api\/td-rest\/(quote|time_series)(\?.*)?$/,
      ready: () => tdPool.size > 0,
      missing: TD_MISSING,
      to: (m) => `/${m[1]}${m[2] ?? ''}`,
      proxy: tdRest,
    },
    {
      /**
       * Candles from Yahoo, for zero Twelve Data credits.
       *
       * A BARE path with no segment after the prefix, so on Vercel this needs
       * the static api/yahoo-chart.js — not a [...path] catch-all. `to`
       * returns null for anything that fails validation, which the middleware
       * turns into a 403.
       */
      re: /^\/api\/yahoo-chart(\?.*)?$/,
      ready: () => true, // nothing to configure: no key, no account
      missing: '',
      to: (m) => yahooUpstreamPath(m[1] ?? ''),
      proxy: yahooChart,
    },
    {
      // Key-pool report for the client-side credit meter. Costs no credits:
      // it never touches Twelve Data.
      re: /^\/api\/td-rest\/_status(\?.*)?$/,
      ready: () => tdPool.size > 0,
      missing: TD_MISSING,
      to: (m) => `/_status${m[1] ?? ''}`,
      proxy: tdStatus,
    },
  ];

  /** Connect/Express middleware. Mount at the root. */
  function middleware(req, res, next) {
    const url = req.url || '';
    if (!url.startsWith('/api/')) return next();

    const method = req.method || 'GET';
    if (method !== 'GET') {
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED', errorMessage: 'Only GET is accepted.' });
    }
    for (const route of routes) {
      if ((route.method ?? 'GET') !== method) continue;
      const m = url.match(route.re);
      if (!m) continue;
      if (!route.ready()) {
        return sendJson(res, 503, { error: 'NOT_CONFIGURED', errorMessage: route.missing });
      }
      const target = route.to(m);
      if (target === null) {
        return sendJson(res, 403, { error: 'FORBIDDEN_PATH', errorMessage: `Rejected request to ${url.split('?')[0]}` });
      }
      req.url = target;
      // Handlers are async (Twelve Data key failover); never let a rejection
      // hang the request.
      return Promise.resolve(route.proxy(req, res, next)).catch((err) => {
        sendJson(res, 502, { errorMessage: `Market-data proxy error (${err?.message || err})` });
      });
    }
    // A path that exists but not for this method is a 405, not a 403.
    if (routes.some((r) => r.re.test(url))) {
      return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED', errorMessage: `${method} is not accepted on ${url.split('?')[0]}` });
    }
    return sendJson(res, 403, { error: 'FORBIDDEN_PATH', errorMessage: `Not on the allowlist: ${url.split('?')[0]}` });
  }

  return { middleware, config: cfg };
}
