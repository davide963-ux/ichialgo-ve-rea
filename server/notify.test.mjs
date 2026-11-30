/**
 * The notifier.
 *
 * Two things here are worth more than the rest put together:
 *
 *   1. A failing notifier must never fail a scan. Every send is wrapped,
 *      every error swallowed, and the timeout is real.
 *   2. The message must be plain text that Telegram cannot reject, and the
 *      prices in it must match the pair's quoting convention — a yen price
 *      printed to five decimals is wrong in a way you would act on.
 *
 * The "does not re-announce old signals" property is NOT here: it is a
 * property of the scanner wiring, not of this module, so it is pinned in
 * scanner.e2e.test.mjs against a real database.
 */
import { describe, expect, it, vi } from 'vitest';
import { formatResolution, formatSignal, notify, notifyConfig, priceOf, sendTelegram } from './notify.mjs';

const CFG = { enabled: true, botToken: 'bot-token', chatId: '42' };

const signalRow = (over = {}) => ({
  id: 'ichimoku|EUR/USD|30M|1000',
  symbol: 'EUR/USD',
  timeframe: '30M',
  direction: 'long',
  entry_type: 'pullback',
  entry: 1.16941,
  stop_loss: 1.16712,
  stop_pips: 22.9,
  targets: [1.1717, 1.17399, 1.17628],
  break_even: 1.17041,
  break_even_stop: 1.16951,
  bar_time: 1_700_000_000,
  ...over,
});

describe('notifyConfig', () => {
  it('is off unless BOTH values are present', () => {
    expect(notifyConfig({}).enabled).toBe(false);
    expect(notifyConfig({ TELEGRAM_BOT_TOKEN: 'x' }).enabled).toBe(false);
    expect(notifyConfig({ TELEGRAM_CHAT_ID: '1' }).enabled).toBe(false);
    expect(notifyConfig({ TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: '1' }).enabled).toBe(true);
  });

  it('treats whitespace as absent', () => {
    // A variable pasted with a trailing newline must not half-configure it.
    expect(notifyConfig({ TELEGRAM_BOT_TOKEN: '  ', TELEGRAM_CHAT_ID: '1' }).enabled).toBe(false);
  });
});

describe('priceOf', () => {
  it('quotes a yen pair to 3 places and everything else to 5', () => {
    expect(priceOf('USD/JPY', 155.42)).toBe('155.420');
    expect(priceOf('EUR/USD', 1.16941)).toBe('1.16941');
  });

  it('never prints NaN into a message', () => {
    expect(priceOf('EUR/USD', null)).toBe('—');
    expect(priceOf('EUR/USD', undefined)).toBe('—');
    expect(priceOf('EUR/USD', 'not a number')).toBe('—');
  });
});

describe('formatSignal', () => {
  it('leads with the pair, direction and which entry opened it', () => {
    expect(formatSignal(signalRow())).toContain('🟢 EUR/USD LONG · PULLBACK');
    expect(formatSignal(signalRow({ direction: 'short', entry_type: 'breakout' }))).toContain(
      '🔴 EUR/USD SHORT · KUMO BREAK',
    );
    expect(formatSignal(signalRow({ entry_type: 'retest' }))).toContain('🟢 EUR/USD LONG · KUMO RETEST');
  });

  it('carries every level needed to place the trade', () => {
    const t = formatSignal(signalRow());
    expect(t).toContain('entry 1.16941');
    expect(t).toContain('SL    1.16712');
    expect(t).toContain('1.17170 / 1.17399 / 1.17628');
    expect(t).toContain('a third of the position at each');
  });

  it('shows the risk as a negative, because it is a loss', () => {
    // stop_pips is stored unsigned; a bare "22.9 pip" next to a stop reads
    // like a gain at a glance on a phone.
    expect(formatSignal(signalRow())).toContain('(−22.9 pip)');
  });

  it('states the break-even rule in prices, not as a rule name', () => {
    expect(formatSignal(signalRow())).toContain('stop to 1.16951 once price reaches 1.17041');
  });

  it('omits the break-even line when the trade has none', () => {
    expect(formatSignal(signalRow({ break_even: null }))).not.toContain('BE');
  });

  it('quotes a yen signal in yen precision throughout', () => {
    const t = formatSignal(signalRow({ symbol: 'USD/JPY', entry: 155.42, stop_loss: 155.19, targets: [155.65], break_even: null }));
    expect(t).toContain('entry 155.420');
    expect(t).toContain('SL    155.190');
    expect(t).not.toContain('155.42000');
  });

  it('contains no Markdown or HTML Telegram could reject', () => {
    // The message is sent WITHOUT parse_mode precisely so this can never
    // bite, but an accidental '*' or '_' would still read as noise.
    const t = formatSignal(signalRow());
    expect(t).not.toMatch(/[*_`<>]/);
  });
});

describe('formatResolution', () => {
  const trade = { symbol: 'EUR/USD', direction: 'long' };

  it('counts every banked target as a win', () => {
    // A banked target cannot be given back, so TP1 with the remainder
    // stopped is a win and must not read as a loss.
    for (const r of ['tp1', 'tp2', 'tp3']) {
      expect(formatResolution(trade, { result: r, resultPips: 12, exitPrice: 1.17 })).toContain('✅');
    }
    expect(formatResolution(trade, { result: 'tp3', resultPips: 60, exitPrice: 1.176 })).toContain('all three banked');
  });

  it('distinguishes a stop from a break-even stop', () => {
    expect(formatResolution(trade, { result: 'sl', resultPips: -22.9, exitPrice: 1.16712 })).toContain('stopped out');
    expect(formatResolution(trade, { result: 'be', resultPips: 1, exitPrice: 1.16951 })).toContain('break-even');
  });

  it('signs the pips', () => {
    expect(formatResolution(trade, { result: 'sl', resultPips: -22.9, exitPrice: 1.1 })).toContain('−22.9 pip');
    expect(formatResolution(trade, { result: 'tp1', resultPips: 22.9, exitPrice: 1.1 })).toContain('+22.9 pip');
  });
});

describe('sendTelegram', () => {
  it('posts the message to the bot that the token names', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    expect(await sendTelegram('hello', CFG, { fetch })).toEqual({ ok: true });

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/botbot-token/sendMessage');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ chat_id: '42', text: 'hello', disable_web_page_preview: true });
    // No parse_mode: an unparseable message must never be REJECTED outright.
    expect(body.parse_mode).toBeUndefined();
  });

  it("carries Telegram's own reason out, not just a failure", async () => {
    // The status alone is the least useful part: 400 covers a wrong chat
    // id, a kicked bot and a missing permission, and each has a different
    // fix. The description is what makes a failure actionable.
    const fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }),
    });
    expect(await sendTelegram('x', CFG, { fetch })).toEqual({
      ok: false,
      error: 'HTTP 400: Bad Request: chat not found',
    });
  });

  it('still reports a refusal whose body is not JSON', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('not json');
      },
    });
    expect(await sendTelegram('x', CFG, { fetch })).toEqual({ ok: false, error: 'HTTP 502' });
  });

  it('swallows a network error but names it', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('ENOTFOUND'));
    expect(await sendTelegram('x', CFG, { fetch })).toEqual({ ok: false, error: 'ENOTFOUND' });
  });

  it('gives up on a hanging request rather than holding the scan open', async () => {
    // The abort signal has to actually be wired, or a dead Telegram would
    // keep the serverless function alive until the platform kills it.
    const fetch = vi.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    expect(await sendTelegram('x', CFG, { fetch, timeoutMs: 10 })).toEqual({ ok: false, error: 'timed out' });
  });
});

describe('notify', () => {
  it('does nothing at all when unconfigured', async () => {
    const fetch = vi.fn();
    // enabled:false, so a run log can tell "switched off" from "nothing
    // to say" — the two states that are otherwise both {sent:0,failed:0}.
    expect(await notify(['a'], {}, { fetch })).toEqual({ enabled: false, sent: 0, failed: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends nothing for an empty batch', async () => {
    const fetch = vi.fn();
    // Same zeros, different meaning: configured, with nothing to announce.
    expect(await notify([], {}, { config: CFG, fetch })).toEqual({ enabled: true, sent: 0, failed: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends in the order things happened', async () => {
    const seen = [];
    const fetch = vi.fn(async (_u, init) => {
      seen.push(JSON.parse(init.body).text);
      return { ok: true };
    });
    await notify(['first', 'second', 'third'], {}, { config: CFG, fetch });
    expect(seen).toEqual(['first', 'second', 'third']);
  });

  it('counts failures separately and keeps going after one', async () => {
    // One bad send must not stop the rest: a stop notification lost because
    // an entry notification failed is the worst of both.
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: true });
    expect(await notify(['a', 'b', 'c'], {}, { config: CFG, fetch })).toEqual({
      enabled: true,
      sent: 2,
      failed: 1,
      errors: ['boom'],
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('never throws, whatever fetch does', async () => {
    const fetch = vi.fn(() => {
      throw new Error('synchronous explosion');
    });
    await expect(notify(['a'], {}, { config: CFG, fetch })).resolves.toEqual({
      enabled: true,
      sent: 0,
      failed: 1,
      errors: ['synchronous explosion'],
    });
  });

  it('reports each distinct reason once, capped', async () => {
    // Seven pairs all failing for the same reason is one fact, not seven.
    const fetch = vi.fn().mockRejectedValue(new Error('same reason'));
    const out = await notify(['a', 'b', 'c', 'd'], {}, { config: CFG, fetch });
    expect(out).toEqual({ enabled: true, sent: 0, failed: 4, errors: ['same reason'] });
  });
});
