/**
 * Web Push: the formatting, and the pruner.
 *
 * The pruner gets the most attention here by a wide margin, because it is the
 * only part of this system whose failure is UNRECOVERABLE. A send that fails is
 * one missed notification; a pruner that deletes the wrong rows destroys the
 * subscriber list, and there is no way to ask people to subscribe again.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  classifyPushError,
  formatPush,
  pushAll,
  pushConfig,
} from './push.mjs';

const CFG = { enabled: true, publicKey: 'pub', privateKey: 'priv', subject: 'mailto:a@b.c' };

const sub = (n) => ({ endpoint: `https://push.example/${n}`, p256dh: 'k', auth: 'a' });

const signal = {
  kind: 'signal',
  row: {
    id: 'sig-1',
    symbol: 'EUR/USD',
    direction: 'LONG',
    entry: 1.08432,
    stop_loss: 1.08192,
    targets: [1.08672, 1.08912, 1.09152],
    timeframe: '30M',
    entry_type: 'breakout',
  },
};

/** A send that fails with a given HTTP status, the way web-push reports it. */
const failWith = (statusCode) => {
  const err = new Error('nope');
  err.statusCode = statusCode;
  err.body = 'push service said no';
  throw err;
};

describe('pushConfig', () => {
  it('is off unless all three values are present', () => {
    expect(pushConfig({}).enabled).toBe(false);
    expect(pushConfig({ VAPID_PUBLIC_KEY: 'p' }).enabled).toBe(false);
    expect(pushConfig({ VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'k' }).enabled).toBe(false);
    expect(
      pushConfig({ VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'k', VAPID_SUBJECT: 'mailto:a@b' })
        .enabled,
    ).toBe(true);
  });

  /** Half-configured must be OFF, not throwing on every scan. */
  it('does not throw on a blank-but-present value', () => {
    expect(pushConfig({ VAPID_PUBLIC_KEY: '  ', VAPID_PRIVATE_KEY: 'k', VAPID_SUBJECT: 's' }).enabled).toBe(false);
  });
});

describe('classifyPushError', () => {
  /**
   * THE DISTINCTION THIS WHOLE FILE EXISTS FOR.
   *
   * 404/410 is the push service saying the subscription is permanently gone,
   * and the row should go. 401/403 is OUR credentials being wrong, which
   * affects every row equally — pruning on it would empty the table on the
   * first scan after a bad VAPID environment variable.
   */
  it('treats only 404 and 410 as gone', () => {
    expect(classifyPushError(404)).toBe('gone');
    expect(classifyPushError(410)).toBe('gone');
  });

  it('treats our own faults as faults, never as gone', () => {
    for (const code of [400, 401, 403, 413]) {
      expect(classifyPushError(code), `status ${code}`).toBe('fault');
    }
  });

  it('treats rate limits, server errors and no status at all as soft', () => {
    for (const code of [429, 500, 502, 503, undefined, null, 'ECONNRESET']) {
      expect(classifyPushError(code), `status ${code}`).toBe('soft');
    }
  });
});

describe('formatPush', () => {
  it('writes a signal as one line of title and one of body', () => {
    const out = formatPush(signal);
    expect(out.title).toContain('BUY');
    expect(out.title).toContain('EUR/USD');
    expect(out.body).toContain('1.08432');
    expect(out.body).toContain('1.08192');
    expect(out.url).toBe('/pair/EURUSD');
  });

  /** A lock screen shows about one line; the Telegram text is twenty. */
  it('is far shorter than the Telegram message for the same event', async () => {
    const { telegramTextOf } = await import('./notify.mjs');
    const push = formatPush(signal);
    expect(`${push.title}${push.body}`.length).toBeLessThan(
      telegramTextOf(signal).length / 2,
    );
  });

  it('quotes JPY pairs to three decimals and the rest to five', () => {
    const jpy = formatPush({
      ...signal,
      row: { ...signal.row, symbol: 'USD/JPY', entry: 160.919, stop_loss: 160.619, targets: [161.2] },
    });
    expect(jpy.body).toContain('160.919');
    expect(jpy.body).not.toContain('160.91900');
  });

  /** Tags key off the EVENT, so TP1 and TP2 on one trade both appear. */
  it('gives each target its own tag, and a re-sent one the same tag', () => {
    const trade = { id: 't1', symbol: 'EUR/USD', direction: 'LONG', banked_pips: 22 };
    const tp1 = formatPush({ kind: 'target', trade, targetsHit: 1, total: 3 });
    const tp2 = formatPush({ kind: 'target', trade, targetsHit: 2, total: 3 });
    expect(tp1.tag).not.toBe(tp2.tag);
    expect(formatPush({ kind: 'target', trade, targetsHit: 1, total: 3 }).tag).toBe(tp1.tag);
  });

  it('quotes the real stop at break-even, and does not promise the trade is safe', () => {
    const out = formatPush({
      kind: 'breakEven',
      trade: { id: 't1', symbol: 'GBP/USD', direction: 'SHORT', entry: 1.265, break_even_stop: 1.2649 },
    });
    expect(out.body).toContain('1.26490');
    expect(out.body).toContain('Targets unchanged.');
    expect(out.body).not.toMatch(/no longer lose|cannot lose|risk.free/i);
  });

  it('distinguishes a win, a stop, a break-even and an expiry', () => {
    const trade = { id: 't1', symbol: 'EUR/USD', direction: 'LONG', result_pips: 44 };
    const head = (result) => formatPush({ kind: 'resolution', trade, outcome: { result } }).title;
    expect(head('tp2')).toContain('WIN');
    expect(head('sl')).toContain('stop loss');
    expect(head('be')).toContain('break-even');
    expect(head('expired')).toContain('expired');
  });

  it('returns null for an event kind it does not know', () => {
    expect(formatPush({ kind: 'something-new' })).toBe(null);
  });
});

describe('pushAll', () => {
  const deps = (over = {}) => ({
    config: CFG,
    listPushSubs: async () => [sub(1), sub(2), sub(3)],
    deletePushSubs: vi.fn(async (list) => list.length),
    markPushResults: vi.fn(async () => undefined),
    prunePushJunk: vi.fn(async () => 0),
    ...over,
  });

  it('is off, and touches nothing, with no VAPID keys', async () => {
    const list = vi.fn();
    const out = await pushAll([signal], {}, { config: { enabled: false }, listPushSubs: list });
    expect(out).toEqual({ enabled: false, subscribers: 0, sent: 0, failed: 0, pruned: 0 });
    expect(list).not.toHaveBeenCalled();
  });

  it('does not read the subscriber table when there is nothing to say', async () => {
    const list = vi.fn(async () => [sub(1)]);
    const out = await pushAll([], {}, deps({ listPushSubs: list }));
    expect(out.sent).toBe(0);
    expect(list).not.toHaveBeenCalled();
  });

  it('sends one notification per subscriber per event', async () => {
    const sendNotification = vi.fn(async () => undefined);
    const out = await pushAll(
      [signal, { kind: 'breakEven', trade: { id: 't', symbol: 'EUR/USD', direction: 'LONG', entry: 1, break_even_stop: 1 } }],
      {},
      deps({ sendNotification }),
    );
    // 2 events x 3 subscribers
    expect(sendNotification).toHaveBeenCalledTimes(6);
    expect(out.sent).toBe(6);
    expect(out.failed).toBe(0);
    expect(out.subscribers).toBe(3);
  });

  it('deletes a subscription the push service reports as gone', async () => {
    const d = deps({
      sendNotification: async (s) => (s.endpoint.endsWith('/2') ? failWith(410) : undefined),
    });
    const out = await pushAll([signal], {}, d);
    expect(d.deletePushSubs).toHaveBeenCalledWith([sub(2).endpoint], {});
    expect(out.pruned).toBe(1);
    expect(out.sent).toBe(2);
  });

  /**
   * The catastrophic case, pinned.
   *
   * Bad VAPID keys fail EVERY send with 401. If that classified as 'gone' this
   * assertion would find all three subscribers deleted — the entire table, from
   * one wrong environment variable, with no way to get them back.
   */
  it('deletes nothing when every send fails on our own credentials', async () => {
    const d = deps({ sendNotification: async () => failWith(401) });
    const out = await pushAll([signal], {}, d);
    expect(d.deletePushSubs).not.toHaveBeenCalled();
    expect(out.pruned).toBe(0);
    expect(out.failed).toBe(3);
    // And it is reported, because a notifier failing silently is the failure
    // this project keeps having.
    expect(out.errors?.[0]).toContain('401');
  });

  it('keeps a subscription that is merely rate limited, and counts the failure', async () => {
    const d = deps({ sendNotification: async () => failWith(429) });
    const out = await pushAll([signal], {}, d);
    expect(d.deletePushSubs).not.toHaveBeenCalled();
    expect(d.markPushResults).toHaveBeenCalledWith(
      { ok: [], soft: [sub(1).endpoint, sub(2).endpoint, sub(3).endpoint] },
      {},
    );
    expect(out.failed).toBe(3);
  });

  /** A row that has never worked and keeps failing is junk somebody POSTed. */
  it('runs the junk pruner after a round with soft failures', async () => {
    const d = deps({ sendNotification: async () => failWith(500), prunePushJunk: vi.fn(async () => 2) });
    const out = await pushAll([signal], {}, d);
    expect(d.prunePushJunk).toHaveBeenCalled();
    expect(out.pruned).toBe(2);
  });

  it('does not run the junk pruner when every send succeeded', async () => {
    const d = deps({ sendNotification: async () => undefined });
    await pushAll([signal], {}, d);
    expect(d.prunePushJunk).not.toHaveBeenCalled();
  });

  /**
   * A subscriber that accepted one event and failed another is working. Marking
   * them soft on that evidence would push a live device towards the junk
   * threshold.
   */
  it('treats a subscriber that succeeded at least once as healthy', async () => {
    let n = 0;
    const d = deps({
      listPushSubs: async () => [sub(1)],
      sendNotification: async () => (n++ === 0 ? undefined : failWith(500)),
    });
    await pushAll(
      [signal, { kind: 'resolution', trade: { id: 't', symbol: 'EUR/USD' }, outcome: { result: 'tp1' } }],
      {},
      d,
    );
    expect(d.markPushResults).toHaveBeenCalledWith({ ok: [sub(1).endpoint], soft: [] }, {});
  });

  /**
   * Best-effort, and worth being precise about what it does and does not do.
   *
   * The queue is event-major — every subscriber for event 1, then event 2 — so
   * by the time the second event's jobs are picked up, the first event's 410s
   * have been recorded and those endpoints are skipped. It is NOT a guarantee
   * for the first event: twelve workers all take a job before any of them has
   * recorded anything, and with fewer jobs than workers nothing is skipped at
   * all. That costs a duplicate 410, which is harmless, so the saving is only
   * claimed where it is real: many subscribers, more than one event.
   */
  it('skips a known-gone subscription on later events', async () => {
    const dead = 7;
    const sendNotification = vi.fn(async (s) =>
      s.endpoint.endsWith(`/${dead}`) ? failWith(410) : undefined,
    );
    const d = deps({
      listPushSubs: async () => Array.from({ length: 30 }, (_, i) => sub(i)),
      sendNotification,
    });
    await pushAll([signal, { kind: 'resolution', trade: { id: 't', symbol: 'EUR/USD' }, outcome: { result: 'tp1' } }], {}, d);

    const toDead = sendNotification.mock.calls.filter(([s]) => s.endpoint.endsWith(`/${dead}`));
    // Tried once on the first event, not again on the second.
    expect(toDead).toHaveLength(1);
    // Everybody else got both.
    expect(sendNotification).toHaveBeenCalledTimes(30 + 29);
  });

  /**
   * The run summary is written AFTER the notifiers. An overrun would not just
   * lose notifications, it would leave the run row unfinished and the dashboard
   * showing a scan that hung.
   */
  it('stops at its deadline and reports what it skipped', async () => {
    let clock = 0;
    const d = deps({
      listPushSubs: async () => Array.from({ length: 50 }, (_, i) => sub(i)),
      // Every send advances the clock by a second.
      sendNotification: async () => {
        clock += 1000;
      },
      now: () => clock,
      budgetMs: 5000,
    });
    const out = await pushAll([signal], {}, d);
    expect(out.skipped).toBeGreaterThan(0);
    expect(out.sent + out.skipped).toBe(50);
    // And it still wrote down what it learned rather than throwing it away.
    expect(d.markPushResults).toHaveBeenCalled();
  });

  it('caps the distinct errors it reports', async () => {
    let code = 500;
    const d = deps({
      listPushSubs: async () => Array.from({ length: 10 }, (_, i) => sub(i)),
      sendNotification: async () => failWith(code++),
    });
    const out = await pushAll([signal], {}, d);
    expect(out.errors.length).toBeLessThanOrEqual(3);
  });
});
