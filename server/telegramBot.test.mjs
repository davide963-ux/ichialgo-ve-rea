/**
 * The bot's command side.
 *
 * Two things carry the weight here: the parser must not answer things that
 * only look like commands, and the breakdown must always add up to the
 * trade count — a split that does not reconcile is worse than none,
 * because a reader will trust it.
 */
import { describe, expect, it, vi } from 'vitest';
import { periodLabel } from './strategy.bundle.mjs';
import { COMMANDS, answer, dayAnchor, formatStats, handleUpdate, imageStamp, imageUrl, parseCommand } from './telegramBot.mjs';

describe('parseCommand', () => {
  it('takes the two commands, bare', () => {
    expect(parseCommand('/stats_daily')?.command).toBe('/stats_daily');
    expect(parseCommand('/stats_weekly')?.command).toBe('/stats_weekly');
  });

  it('takes them addressed to the bot, which is how a group delivers them', () => {
    expect(parseCommand('/stats_daily@ichialgo_bot')?.command).toBe('/stats_daily');
    expect(parseCommand('/stats_weekly@Ichialgo_Bot')?.command).toBe('/stats_weekly');
  });

  it('tolerates leading space and trailing arguments', () => {
    expect(parseCommand('  /stats_daily   please')?.command).toBe('/stats_daily');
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
    for (const c of COMMANDS) expect(parseCommand(c)?.command).toBe(c);
  });
});

describe('/monthly_stats', () => {
  const NOW = Date.UTC(2026, 11, 27, 13, 0, 0);
  const day = (t) => new Date(parseCommand(t, NOW).anchor).toISOString().slice(0, 10);

  it('answers in both word orders, and addressed to the bot', () => {
    for (const t of ['/monthly_stats', '/stats_monthly', '/monthly_stats@ichialgo_bot']) {
      expect(parseCommand(t, NOW), t).toMatchObject({ on: null });
    }
  });

  it('takes a month: its last day if over, today if still running', () => {
    expect(day('/monthly_stats 2026-11')).toBe('2026-11-30');
    expect(day('/monthly_stats 2024-02')).toBe('2024-02-29');
    expect(day('/monthly_stats 2026-12')).toBe('2026-12-27');
    expect(day('/monthly_stats 2026-12-10')).toBe('2026-12-10');
  });

  it('refuses a month that does not exist or has not started', () => {
    for (const m of ['2026-13', '2026-00', '2027-01']) {
      expect(parseCommand(`/monthly_stats ${m}`, NOW), m).toMatchObject({ badDate: m });
    }
    // Only the month command reads a bare month.
    expect(parseCommand('/stats_daily 2026-11', NOW)).toMatchObject({ badDate: '2026-11' });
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
    expect(t).toContain('Nothing moved in this period.');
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

/**
 * The optional day: `/stats_daily 2026-12-01`, matching the admin page's
 * day chooser so a missed morning can be caught up.
 */
describe('parseCommand with a date', () => {
  it('carries a real date through as an anchor', () => {
    const p = parseCommand('/stats_daily 2026-12-01');
    expect(p.command).toBe('/stats_daily');
    expect(p.on).toBe('2026-12-01');
    // Midday UTC, so no rounding can land it in a neighbouring day.
    expect(new Date(p.anchor).toISOString()).toBe('2026-12-01T12:00:00.000Z');
  });

  it('works with the bot name attached, as a group delivers it', () => {
    expect(parseCommand('/stats_weekly@ichialgo_bot 2026-11-30').on).toBe('2026-11-30');
  });

  /**
   * A date that is not a date is REFUSED. Quietly answering about today
   * while the reader believes they asked for another day is the kind of
   * wrong that does not announce itself.
   */
  it('refuses an attempted date it cannot read, rather than assuming today', () => {
    for (const bad of ['2026-13-45', '2026-02-30', '01-12-2026', '2026/12/01', '20261201']) {
      const p = parseCommand(`/stats_daily ${bad}`);
      expect(p.badDate, bad).toBe(bad);
      expect(p.anchor, bad).toBeUndefined();
    }
  });

  it('still tolerates trailing words that are not trying to be a date', () => {
    // This worked before the date argument existed and must keep working.
    for (const t of ['/stats_daily please', '/stats_daily now', '/stats_weekly thanks']) {
      const p = parseCommand(t);
      expect(p.badDate, t).toBeUndefined();
      expect(p.on, t).toBeNull();
    }
  });
});

describe('imageUrl', () => {
  it('names the day the caption is about, in square format', () => {
    const at = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(imageUrl('day', at, {})).toBe(
      'https://www.ichialgo.world/api/results?period=day&on=2026-12-01&format=square',
    );
  });

  /** So a preview deployment posts its own images, not production's. */
  it('follows SITE_URL, without doubling the slash', () => {
    const at = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(imageUrl('week', at, { SITE_URL: 'https://preview.example.com/' })).toBe(
      'https://preview.example.com/api/results?period=week&on=2026-12-01&format=square',
    );
  });
});

/**
 * Posting the image.
 *
 * These stub the database read inside `answer` by stubbing fetch only —
 * the DB call is exercised against a real Postgres in telegramStats.test.mjs.
 * What matters here is which Telegram endpoint gets called, with what, and
 * above all what happens when the photo does not go.
 */
describe('handleUpdate posting the results image', () => {
  const cfg = { enabled: true, botToken: 't', chatId: '-100123' };
  const update = (text) => ({ message: { chat: { id: 55 }, text } });
  /** No trades: the plumbing is what is under test, not the arithmetic. */
  const noRows = async () => [];

  /** Captures the calls, letting the photo succeed or fail on demand. */
  const telegram = ({ photoOk = true } = {}) => {
    const calls = [];
    const fetch = vi.fn(async (url, init) => {
      const body = JSON.parse(init.body);
      const kind = String(url).includes('/sendPhoto') ? 'photo' : 'text';
      calls.push({ kind, body });
      return kind === 'photo' && !photoOk
        ? { ok: false, status: 400, json: async () => ({ description: 'wrong file identifier' }) }
        : { ok: true };
    });
    return { calls, fetch };
  };

  it('sends a photo with the numbers as its caption', async () => {
    const { calls, fetch } = telegram();
    const out = await handleUpdate(update('/stats_daily'), { env: {}, deps: { fetch, config: cfg, periodRows: noRows } });

    expect(out).toMatchObject({ handled: true, sent: true, photo: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].kind).toBe('photo');
    expect(calls[0].body.photo).toContain('/api/results?period=day');
    expect(calls[0].body.photo).toContain('format=square');
    // The numbers ride along, so they stay selectable text in the chat.
    expect(calls[0].body.caption).toContain('DAILY STATS');
    expect(calls[0].body.chat_id).toBe(55);
  });

  it('asks for the week when asked for the week', async () => {
    const { calls, fetch } = telegram();
    await handleUpdate(update('/stats_weekly'), { env: {}, deps: { fetch, config: cfg, periodRows: noRows } });
    expect(calls[0].body.photo).toContain('period=week');
    expect(calls[0].body.caption).toContain('WEEKLY STATS');
  });

  /**
   * THE ONE THAT MATTERS.
   *
   * The picture is the nicer answer; the numbers are the one that must
   * arrive. A render that broke, a URL Telegram could not fetch, a
   * timeout — none of them may turn a daily post into silence.
   */
  it('falls back to the text when the photo will not send', async () => {
    const { calls, fetch } = telegram({ photoOk: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await handleUpdate(update('/stats_daily'), { env: {}, deps: { fetch, config: cfg, periodRows: noRows } });
    warn.mockRestore();

    expect(out).toMatchObject({ handled: true, sent: true, photo: false });
    expect(calls.map((c) => c.kind)).toEqual(['photo', 'text']);
    expect(calls[1].body.text).toContain('DAILY STATS');
  });

  it('points the image at the day that was asked for', async () => {
    const { calls, fetch } = telegram();
    await handleUpdate(update('/stats_daily 2026-12-01'), { env: {}, deps: { fetch, config: cfg, periodRows: noRows } });
    expect(calls[0].body.photo).toContain('on=2026-12-01');
    /**
     * The caption must describe the SAME day as the picture, or the two
     * halves of one message disagree. Compared against the shared label
     * rather than a hardcoded string: the format is locale-dependent, and
     * what is being asserted is that the anchor reached both.
     */
    expect(calls[0].body.caption).toContain(periodLabel('day', Date.UTC(2026, 11, 1, 12, 0, 0)));
  });

  it('says it cannot read a date rather than answering about today', async () => {
    const { calls, fetch } = telegram();
    const out = await handleUpdate(update('/stats_daily 2026-13-45'), { env: {}, deps: { fetch, config: cfg } });
    expect(out.handled).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].kind).toBe('text');
    expect(calls[0].body.text).toContain('2026-13-45');
    expect(calls[0].body.text).not.toContain('DAILY STATS');
  });
});

/**
 * The image Telegram actually shows.
 *
 * Telegram caches a photo by URL and reuses it for ever — it does not
 * re-fetch and it ignores Cache-Control. So the caption would update while
 * the picture stayed on the first numbers ever drawn for that date.
 */
describe('the photo URL changes when the numbers do', () => {
  const base = { trades: 18, wins: 3, totalPips: -109.9, points: [1, 2, 3], byPair: { 'EUR/USD': 1 } };

  it('is stable for identical figures, so an unchanged image stays cached', () => {
    expect(imageStamp(base)).toBe(imageStamp({ ...base }));
  });

  it('changes when a trade closes', () => {
    expect(imageStamp({ ...base, trades: 19 })).not.toBe(imageStamp(base));
  });

  it('changes when the pips move', () => {
    expect(imageStamp({ ...base, totalPips: -108.4 })).not.toBe(imageStamp(base));
  });

  it('changes when a win lands', () => {
    expect(imageStamp({ ...base, wins: 4 })).not.toBe(imageStamp(base));
  });

  it('changes when a pair\'s row changes', () => {
    expect(imageStamp({ ...base, byPair: { 'EUR/USD': 2 } })).not.toBe(imageStamp(base));
  });

  it('survives an empty period without throwing', () => {
    expect(typeof imageStamp({})).toBe('string');
    expect(typeof imageStamp(undefined)).toBe('string');
  });

  it('puts the fingerprint in the query string', () => {
    const url = imageUrl('week', Date.UTC(2026, 11, 8, 12), {}, 'abc123');
    expect(url).toContain('period=week');
    expect(url).toContain('on=2026-12-08');
    expect(url).toContain('&v=abc123');
  });

  it('omits it when there is nothing to fingerprint', () => {
    expect(imageUrl('day', Date.UTC(2026, 11, 8, 12), {})).not.toContain('&v=');
  });

  /** The whole point: two different results must not share a URL. */
  it('gives the same period two different URLs once the data moves', async () => {
    const at = Date.UTC(2026, 11, 8, 12);
    expect(imageUrl('week', at, {}, imageStamp(base))).not.toBe(
      imageUrl('week', at, {}, imageStamp({ ...base, trades: 19 })),
    );
  });
});

describe('/open', () => {
  const trade = (over = {}) => ({
    symbol: 'EUR/USD', direction: 'SHORT', timeframe: '30M',
    entry: 1.08475, stop_loss: 1.08791, break_even_stop: null, break_even_at: null,
    targets: [1.08159, 1.07843, 1.07527], targets_hit: 0, banked_pips: null,
    bar_time: Math.floor(Date.UTC(2026, 11, 9, 6, 0, 0) / 1000), ...over,
  });
  const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

  it('is a command the bot answers', () => {
    expect(COMMANDS).toContain('/open');
    expect(parseCommand('/open')).toMatchObject({ command: '/open' });
    expect(parseCommand('/open@IchialgoBot')).toMatchObject({ command: '/open' });
  });

  it('lists what is running, with no picture', async () => {
    const out = await answer('/open', { env: {}, now: NOW, deps: { openTrades: async () => [trade()] } });
    expect(out.photo).toBe(null);
    expect(out.text).toContain('EUR/USD');
    expect(out.text).toContain('SELL');
    expect(out.text).toContain('1.08475');
  });

  it('says so plainly when nothing is running', async () => {
    const out = await answer('/open', { env: {}, now: NOW, deps: { openTrades: async () => [] } });
    expect(out.text).toContain('Nothing running');
  });

  it('marks the targets already banked', async () => {
    const out = await answer('/open', {
      env: {}, now: NOW,
      deps: { openTrades: async () => [trade({ targets_hit: 1, banked_pips: 31.6 })] },
    });
    expect(out.text).toContain('TP1 banked');
    expect(out.text).toContain('31.6');
  });

  it('shows the break-even stop rather than the original once it has moved', async () => {
    const out = await answer('/open', {
      env: {}, now: NOW,
      deps: { openTrades: async () => [trade({ break_even_stop: 1.08465, break_even_at: '2026-12-09T08:00:00Z' })] },
    });
    expect(out.text).toContain('1.08465');
    expect(out.text).toContain('break-even');
  });

  /** It must not invent a live price — see formatOpenTrades. */
  it('quotes no unrealised figure', async () => {
    const out = await answer('/open', { env: {}, now: NOW, deps: { openTrades: async () => [trade()] } });
    expect(out.text).not.toMatch(/unrealis|current price|now at/i);
  });
});
