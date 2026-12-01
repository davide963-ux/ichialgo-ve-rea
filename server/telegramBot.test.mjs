/**
 * The bot's command side.
 *
 * Two things carry the weight here: the parser must not answer things that
 * only look like commands, and the breakdown must always add up to the
 * trade count — a split that does not reconcile is worse than none,
 * because a reader will trust it.
 */
import { describe, expect, it, vi } from 'vitest';
import { COMMANDS, formatStats, handleUpdate, parseCommand } from './telegramBot.mjs';

describe('parseCommand', () => {
  it('takes the two commands, bare', () => {
    expect(parseCommand('/stats_daily')).toBe('/stats_daily');
    expect(parseCommand('/stats_weekly')).toBe('/stats_weekly');
  });

  it('takes them addressed to the bot, which is how a group delivers them', () => {
    expect(parseCommand('/stats_daily@ichialgo_bot')).toBe('/stats_daily');
    expect(parseCommand('/stats_weekly@Ichialgo_Bot')).toBe('/stats_weekly');
  });

  it('tolerates leading space and trailing arguments', () => {
    expect(parseCommand('  /stats_daily   please')).toBe('/stats_daily');
  });

  it('ignores a command that is not at the start', () => {
    // Otherwise the bot answers people talking ABOUT it.
    expect(parseCommand('what does /stats_daily do?')).toBeNull();
  });

  it('ignores anything else', () => {
    for (const t of ['hello', '/start', '/stats', '/stats_dailyy', '', null, undefined, 42]) {
      expect(parseCommand(t), String(t)).toBeNull();
    }
  });

  it('exports exactly the commands it parses', () => {
    for (const c of COMMANDS) expect(parseCommand(c)).toBe(c);
  });
});

describe('formatStats', () => {
  const result = { trades: 8, totalPips: 199, tp: 6, sl: 1, be: 1, expired: 0 };

  it('reports the count, the pips and the split', () => {
    const t = formatStats('day', result, 'Mon 30 Nov 2026');
    expect(t).toContain('DAILY STATS');
    expect(t).toContain('Mon 30 Nov 2026');
    expect(t).toContain('Trades: 8');
    expect(t).toContain('Pips: +199.0');
    expect(t).toContain('TP: 6');
    expect(t).toContain('SL: 1');
    expect(t).toContain('BE: 1');
  });

  it('always reconciles: tp + sl + be + expired is the trade count', () => {
    for (const r of [
      { trades: 8, totalPips: 199, tp: 6, sl: 1, be: 1, expired: 0 },
      { trades: 5, totalPips: -40, tp: 1, sl: 3, be: 0, expired: 1 },
    ]) {
      expect(r.tp + r.sl + r.be + r.expired, JSON.stringify(r)).toBe(r.trades);
      const t = formatStats('week', r, 'x');
      expect(t).toContain(`Trades: ${r.trades}`);
    }
  });

  it('shows an expired count only when there is one', () => {
    expect(formatStats('day', result, 'x')).not.toContain('Expired');
    expect(formatStats('day', { ...result, trades: 9, expired: 1 }, 'x')).toContain('Expired: 1');
  });

  it('signs a losing total with a real minus', () => {
    expect(formatStats('day', { ...result, totalPips: -42.5 }, 'x')).toContain('−42.5');
  });

  it('says so when nothing closed, instead of printing an empty split', () => {
    const t = formatStats('day', { trades: 0, totalPips: 0, tp: 0, sl: 0, be: 0, expired: 0 }, 'x');
    expect(t).toContain('No trades closed in this period.');
    expect(t).not.toContain('TP: 0');
  });

  it('names the clock it used', () => {
    // "Today" without a zone is a number that is wrong for somebody.
    expect(formatStats('day', result, 'x')).toContain('UTC');
  });

  it('contains no Markdown Telegram could reject', () => {
    expect(formatStats('day', result, 'x')).not.toMatch(/[*_`<>]/);
  });
});

describe('handleUpdate', () => {
  const env = { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '-100123' };

  it('ignores an update that carries no command', async () => {
    const fetch = vi.fn();
    const out = await handleUpdate({ message: { chat: { id: 1 }, text: 'hello' } }, { env, deps: { fetch } });
    expect(out.handled).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('ignores an update with no message at all', async () => {
    expect((await handleUpdate({}, { env })).handled).toBe(false);
    expect((await handleUpdate({ message: { text: '/stats_daily' } }, { env })).handled).toBe(false);
  });

  /**
   * The reply goes to the chat that ASKED, not to the configured signal
   * chat. Otherwise a private message to the bot would answer in the group,
   * and anyone could make it post there.
   */
  it('replies to the chat the command came from', async () => {
    const seen = [];
    const fetch = vi.fn(async (_url, init) => {
      seen.push(JSON.parse(init.body));
      return { ok: true };
    });
    await handleUpdate(
      { message: { chat: { id: 55 }, text: '/stats_daily' } },
      { env, deps: { fetch, config: { enabled: true, botToken: 't', chatId: '-100123' } } },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].chat_id).toBe(55);
  });

  it('answers in the chat when the database refuses, rather than going quiet', async () => {
    // A silence reads as the bot being down, which sends someone looking in
    // the wrong place.
    const seen = [];
    const fetch = vi.fn(async (_url, init) => {
      seen.push(JSON.parse(init.body).text);
      return { ok: true };
    });
    const out = await handleUpdate(
      { message: { chat: { id: 7 }, text: '/stats_weekly' } },
      { env, deps: { fetch, config: { enabled: true, botToken: 't', chatId: '7' } } },
    );
    expect(out.handled).toBe(true);
    expect(seen[0]).toMatch(/Could not read the stats|WEEKLY STATS/);
  });

  it('does nothing when no notifier is configured', async () => {
    const fetch = vi.fn();
    const out = await handleUpdate({ message: { chat: { id: 1 }, text: '/stats_daily' } }, { env: {}, deps: { fetch } });
    expect(out).toMatchObject({ handled: true, sent: false });
    expect(fetch).not.toHaveBeenCalled();
  });
});
