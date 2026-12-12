/**
 * The backtest.
 *
 * The property that matters most is not any number it produces — it is that
 * it contains NO STRATEGY CODE. The engine this replaced was a second
 * implementation that needed parity tests to stop it drifting from the
 * scanner, and when the two disagreed there was no way to say which was the
 * system. So the first tests here are about what the file does not do.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { FETCH_BARS, WINDOW_DAYS, runBacktest } from './backtest.mjs';
import { PAIRS } from './strategy.bundle.mjs';

/**
 * The stub below answers for every pair, so each of these counts is "one
 * per scanned pair". Derived rather than written as a number: it was 6, and
 * adding GBP/JPY and AUD/JPY broke five tests that were asserting the size
 * of the pair list by accident while meaning to assert the arithmetic.
 */
const N = PAIRS.length;

const source = readFileSync(new URL('./backtest.mjs', import.meta.url), 'utf8');

/**
 * The file with its comments removed.
 *
 * The prose explains why the cloud needs a warm-up, so it names Senkou B.
 * Searching the whole file for indicator names would therefore fail on its
 * own documentation — what matters is that none of them appear in CODE.
 */
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

/** 30M bars, flat, enough of them that the cloud exists. */
const candles = (n, startSeconds) =>
  Array.from({ length: n }, (_, i) => ({
    time: startSeconds + i * 1800,
    open: 1.1,
    high: 1.1002,
    low: 1.0998,
    close: 1.1,
  }));

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const scannerConfig = () => ({ timeframe: '30M', td: { keys: ['k'], rest: '' } });

describe('it is not a second implementation', () => {
  /**
   * If any of these appear here, the rules have been written down twice and
   * the two copies will disagree. The detector and the resolver are imported,
   * never reimplemented.
   */
  it('reimplements no part of the strategy', () => {
    for (const forbidden of ['senkou', 'tenkan', 'kijun', 'chikou', 'breakEvenAtPips', 'rewardMultiple', 'stopBuffer']) {
      expect(code.toLowerCase(), forbidden).not.toContain(forbidden.toLowerCase());
    }
  });

  it('calls the scanner\'s own detector, resolver and fetcher', () => {
    expect(source).toContain('analyseIchimoku');
    expect(source).toContain('resolveOpenTrade');
    expect(source).toContain('signalRow');
    expect(source).toContain("from './scanner.mjs'");
  });

  /** Entry/exit decisions must come from the shared config, not literals. */
  it('spreads the live ICHIMOKU config rather than building its own', () => {
    expect(source).toContain('...ICHIMOKU');
  });
});

describe('runBacktest', () => {
  const deps = (over = {}) => ({
    scannerConfig,
    fetchBars: async () => candles(3000, Math.floor(NOW / 1000) - 3000 * 1800),
    analyseIchimoku: () => ({ signals: [], reason: null }),
    resolveOpenTrade: () => null,
    ...over,
  });

  it('reports the window it covers', async () => {
    const out = await runBacktest({ entries: { breakout: true, pullback: true }, now: NOW, deps: deps() });
    expect(out.windowDays).toBe(WINDOW_DAYS);
    expect(out.timeframe).toBe('30M');
    expect(out.overall.trades).toBe(0);
  });

  /**
   * The flag has to reach the DETECTOR. Filtering its output instead would
   * measure neither entry: a disabled entry that still armed would occupy
   * the pair and stop the other one firing.
   */
  it('passes the entries into the detector, not over its output', async () => {
    const analyseIchimoku = vi.fn(() => ({ signals: [], reason: null }));
    await runBacktest({
      entries: { breakout: true, pullback: false },
      now: NOW,
      deps: deps({ analyseIchimoku }),
    });
    const config = analyseIchimoku.mock.calls[0][3];
    expect(config.entries).toEqual({ breakout: true, pullback: false });
  });

  /** The stored-history cutoff would silently shorten the window. */
  it('does not apply the live signals-from cutoff', async () => {
    const analyseIchimoku = vi.fn(() => ({ signals: [], reason: null }));
    await runBacktest({ entries: { breakout: true, pullback: true }, now: NOW, deps: deps({ analyseIchimoku }) });
    expect(analyseIchimoku.mock.calls[0][3].tradeFrom).toBe('none');
  });

  it('asks for enough bars to cover the window plus the cloud warm-up', async () => {
    // 60 days of 30M is ~2,100 bars once weekends are out; the rest is
    // warm-up for a 52-bar span plotted 26 ahead.
    expect(FETCH_BARS).toBeGreaterThan((WINDOW_DAYS * 48 * 5) / 7);
    expect(FETCH_BARS).toBeLessThanOrEqual(5000); // Twelve Data's cap
  });

  /**
   * The shape ticketLevels actually requires: `target` singular is what it
   * validates, and a signal without it produces no row at all.
   */
  const signal = (barTime, entryType = 'breakout') => ({
    id: `sig|${barTime}|${entryType}`,
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    source: 'candle',
    barTime,
    direction: 'LONG',
    entry: 1.1,
    stop: 1.098,
    target: 1.106,
    targets: [1.102, 1.104, 1.106],
    breakEven: null,
    breakEvenStop: null,
    entryType,
    kumo: 'above',
    score: 4,
    checksTotal: 4,
    checks: [],
  });

  it('leaves out signals older than the window', async () => {
    const nowS = Math.floor(NOW / 1000);
    const analyseIchimoku = () => ({
      signals: [signal(nowS - (WINDOW_DAYS + 5) * 86_400), signal(nowS - 3 * 86_400)],
      reason: null,
    });
    const resolveOpenTrade = () => ({ done: true, result: 'tp1', resultPips: 20, targetsHit: 1 });
    const out = await runBacktest({
      entries: { breakout: true, pullback: true },
      now: NOW,
      deps: deps({ analyseIchimoku, resolveOpenTrade }),
    });
    // Every pair shares the stub, so one in-window signal each.
    expect(out.overall.trades).toBe(N);
  });

  it('leaves out a bar that has not closed yet', async () => {
    const nowS = Math.floor(NOW / 1000);
    const analyseIchimoku = () => ({ signals: [signal(nowS)], reason: null });
    const out = await runBacktest({
      entries: { breakout: true, pullback: true },
      now: NOW,
      deps: deps({ analyseIchimoku, resolveOpenTrade: () => ({ done: true, result: 'tp1', resultPips: 20 }) }),
    });
    expect(out.overall.trades).toBe(0);
  });

  /**
   * A position with no result yet is not a scratch. Scoring it as one would
   * report an unfinished trade as a decided one.
   */
  it('counts a still-running trade apart from the totals', async () => {
    const nowS = Math.floor(NOW / 1000);
    const analyseIchimoku = () => ({ signals: [signal(nowS - 2 * 86_400)], reason: null });
    const out = await runBacktest({
      entries: { breakout: true, pullback: true },
      now: NOW,
      deps: deps({ analyseIchimoku, resolveOpenTrade: () => null }),
    });
    expect(out.open).toBe(N);
    expect(out.overall.trades).toBe(0);
  });

  it('splits the result by which entry opened the trade', async () => {
    const nowS = Math.floor(NOW / 1000);
    const analyseIchimoku = () => ({
      signals: [signal(nowS - 3 * 86_400, 'breakout'), signal(nowS - 2 * 86_400, 'pullback')],
      reason: null,
    });
    const out = await runBacktest({
      entries: { breakout: true, pullback: true },
      now: NOW,
      deps: deps({ analyseIchimoku, resolveOpenTrade: () => ({ done: true, result: 'tp1', resultPips: 20 }) }),
    });
    expect(out.byEntry.breakout.trades).toBe(N);
    expect(out.byEntry.pullback.trades).toBe(N);
    // Two entries per pair in this stub.
    expect(out.overall.trades).toBe(2 * N);
  });

  it('counts a stop as a loss and a break-even as neither', async () => {
    const nowS = Math.floor(NOW / 1000);
    const analyseIchimoku = () => ({ signals: [signal(nowS - 3 * 86_400)], reason: null });
    const sl = await runBacktest({
      entries: { breakout: true, pullback: true }, now: NOW,
      deps: deps({ analyseIchimoku, resolveOpenTrade: () => ({ done: true, result: 'sl', resultPips: -20 }) }),
    });
    expect(sl.overall.losses).toBe(N);
    expect(sl.overall.wins).toBe(0);
    const be = await runBacktest({
      entries: { breakout: true, pullback: true }, now: NOW,
      deps: deps({ analyseIchimoku, resolveOpenTrade: () => ({ done: true, result: 'be', resultPips: 1 }) }),
    });
    expect(be.overall.scratches).toBe(N);
    expect(be.overall.losses).toBe(0);
  });

  /** One pair failing must not lose the other five. */
  it('reports a pair that could not be fetched and carries on', async () => {
    let n = 0;
    const fetchBars = async () => {
      if (n++ === 0) throw new Error('Twelve Data 429');
      return candles(3000, Math.floor(NOW / 1000) - 3000 * 1800);
    };
    const out = await runBacktest({
      entries: { breakout: true, pullback: true }, now: NOW, deps: deps({ fetchBars }),
    });
    expect(out.ok).toBe(true);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toContain('429');
    // One pair failed; the rest still reported.
    expect(Object.keys(out.byPair)).toHaveLength(N - 1);
  });

  it('is not ok when every pair failed', async () => {
    const fetchBars = async () => { throw new Error('no key'); };
    const out = await runBacktest({
      entries: { breakout: true, pullback: true }, now: NOW, deps: deps({ fetchBars }),
    });
    expect(out.ok).toBe(false);
  });
});

describe('the admin action', () => {
  it('refuses a configuration the live system would refuse to trade', async () => {
    const { backtest } = await import('./admin.mjs');
    const out = await backtest({ breakout: false, pullback: false }, {});
    expect(out.ok).toBe(false);
    expect(out.error).toBe('BAD_ENTRIES');
  });

  it('refuses anything that is not an entries object', async () => {
    const { backtest } = await import('./admin.mjs');
    for (const bad of [null, undefined, 'both', 42, []]) {
      expect((await backtest(bad, {})).ok, String(bad)).toBe(false);
    }
  });
});
