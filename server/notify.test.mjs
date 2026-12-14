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
import {
  formatBreakEven,
  formatProgress,
  formatResolution,
  formatSignal,
  notify,
  notifyConfig,
  priceOf,
  riskReward,
  sendTelegram,
} from './notify.mjs';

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
  it('is the ticket and nothing else, in order', () => {
    const t = formatSignal(signalRow()).split('\n').filter((l) => l !== '');
    expect(t).toEqual([
      '\u{1F4CA} Pair: EUR/USD',
      '\u{1F7E2} Direction: BUY',
      '\u{1F3AF} Entry: 1.16941',
      '\u{1F6D1} Stop loss: 1.16712',
      '\u{1F947} TP1: 1.17170',
      '\u{1F948} TP2: 1.17399',
      '\u{1F949} TP3: 1.17628',
      '\u2501'.repeat(18),
    ]);
  });

  /**
   * Everything that used to pad the message out. Each line was identical on
   * every signal, so it carried no information and pushed the prices below
   * the fold on a phone.
   */
  it('carries no banner, timeframe, risk/reward, strategy, date or disclaimer', () => {
    const t = formatSignal(signalRow());
    for (const gone of ['FOREX SIGNAL', 'Timeframe', 'RISK/REWARD', 'Strategy', 'Date:', 'Manage your risk']) {
      expect(t, `${gone} must be gone`).not.toContain(gone);
    }
  });

  it('ends with a separating rule, so two signals do not run together', () => {
    const t = formatSignal(signalRow());
    expect(t.endsWith('\u2501'.repeat(18))).toBe(true);
    // And only one rule: there used to be two, bracketing the levels.
    expect(t.split('\u2501'.repeat(18))).toHaveLength(2);
  });

  it('stays short enough to read without scrolling on a phone', () => {
    const lines = formatSignal(signalRow()).split('\n');
    expect(lines.length, 'was 20 lines for six numbers').toBeLessThanOrEqual(11);
  });

  it('reads BUY and SELL, not LONG and SHORT', () => {
    expect(formatSignal(signalRow())).toContain('Direction: BUY');
    expect(formatSignal(signalRow({ direction: 'short' }))).toContain('Direction: SELL');
    expect(formatSignal(signalRow({ direction: 'short' }))).toContain('\u{1F534}');
  });

  it('carries every level needed to place the trade', () => {
    const t = formatSignal(signalRow());
    expect(t).toContain('1.16941');
    expect(t).toContain('1.16712');
    expect(t).toContain('\u{1F947} TP1: 1.17170');
    expect(t).toContain('\u{1F948} TP2: 1.17399');
    expect(t).toContain('\u{1F949} TP3: 1.17628');
  });

  it('derives the risk/reward from the ticket rather than stating it', () => {
    // Targets at 1R/2R/3R today, but a hardcoded "1:3" would go on saying
    // it after someone changed the configuration.
    expect(riskReward(1.0845, 1.0825, [1.086, 1.087, 1.0885])).toBe('1:2');
    expect(riskReward(1.1, 1.099, [1.101, 1.102, 1.103])).toBe('1:3');
    expect(riskReward(1.1, 1.099, [1.1025])).toBe('1:2.5');
  });

  it('has no risk/reward to state when the ticket is unusable', () => {
    expect(riskReward(1.1, 1.1, [1.102])).toBeNull();
    expect(riskReward(1.1, 1.099, [])).toBeNull();
  });

  it('still reads correctly with no targets at all', () => {
    const t = formatSignal(signalRow({ targets: [] }));
    expect(t).toContain('Entry: 1.16941');
    expect(t).toContain('Stop loss: 1.16712');
    expect(t).not.toContain('TP1');
    expect(t.endsWith('\u2501'.repeat(18))).toBe(true);
  });

  it('quotes a yen signal in yen precision throughout', () => {
    const t = formatSignal(
      signalRow({ symbol: 'USD/JPY', entry: 155.42, stop_loss: 155.19, targets: [155.65] }),
    );
    expect(t).toContain('155.420');
    expect(t).toContain('155.190');
    expect(t).not.toContain('155.42000');
  });

  it('contains no Markdown or HTML Telegram could reject', () => {
    // The message is sent WITHOUT parse_mode precisely so this can never
    // bite, but an accidental '*' or '_' would still read as noise.
    expect(formatSignal(signalRow())).not.toMatch(/[*_`<>]/);
  });
});

describe('formatBreakEven', () => {
  const trade = { symbol: 'EUR/USD', direction: 'LONG', entry: 1.1, break_even_stop: 1.1001 };

  it('says what moved and what the stop is now', () => {
    const t = formatBreakEven(trade);
    expect(t).toContain('STOP MOVED TO BREAK-EVEN');
    expect(t).toContain('Pair: EUR/USD');
    expect(t).toContain('Direction: BUY');
    expect(t).toContain('Entry: 1.10000');
    expect(t).toContain('New stop: 1.10010');
    expect(t).toContain('This trade can no longer lose.');
  });

  /**
   * The rule locks the stop a pip PAST the entry so the scratch covers the
   * spread. Quoting "entry" as the new stop would be a small lie, and the
   * whole value of this message is that it can be trusted without checking.
   */
  it('quotes the locked stop, not the entry', () => {
    expect(formatBreakEven(trade)).not.toContain('New stop: 1.10000');
  });

  it('promises no pips, because nothing has been banked', () => {
    expect(formatBreakEven(trade)).not.toMatch(/pips/);
  });

  it('reads a short the right way round', () => {
    const t = formatBreakEven({ symbol: 'USD/JPY', direction: 'SHORT', entry: 155, break_even_stop: 154.99 });
    expect(t).toContain('Direction: SELL');
    expect(t).toContain('Entry: 155.000');
    expect(t).toContain('New stop: 154.990');
  });

  it('contains no Markdown or HTML Telegram could reject', () => {
    expect(formatBreakEven(trade)).not.toMatch(/[*_`<>]/);
  });
});

describe('formatProgress', () => {
  const trade = { symbol: 'EUR/USD', direction: 'LONG', banked_pips: 25 };

  it('says which target and what it is worth', () => {
    const t = formatProgress(trade, 2, 3);
    expect(t).toContain('TARGET HIT');
    expect(t).toContain('\u{1F948} TP2 banked');
    expect(t).toContain('+25.0 pips');
    expect(t).toContain('Still running for TP3.');
  });

  it('does not promise another target when there is none left', () => {
    expect(formatProgress(trade, 3, 3)).toContain('All targets banked.');
    expect(formatProgress(trade, 3, 3)).not.toContain('Still running');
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
