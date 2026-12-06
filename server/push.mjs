/**
 * Web Push - tell a phone about a signal without Telegram.
 *
 * WHY, GIVEN TELEGRAM ALREADY WORKS
 * ─────────────────────────────────
 * The app is installable (see public/manifest.webmanifest), and an installed
 * app that cannot notify is a bookmark. Every person who added it to their
 * home screen still had to keep Telegram open to hear about a trade, which
 * means the install bought them nothing. This is the piece that makes it an
 * app.
 *
 * IT RIDES THE SAME INSERT-GATED EVENTS AS TELEGRAM
 * ─────────────────────────────────────────────────
 * Not a parallel notification path. The scanner builds ONE list of events -
 * the ones the database actually accepted - and both channels format from it
 * (see server/notify.mjs for why detection must never be the trigger). A
 * second source of truth here would eventually disagree with Telegram about
 * what happened, and the version that reaches a lock screen is the one people
 * trade.
 *
 * WHAT GETS A SUBSCRIPTION DELETED, AND WHAT MUST NOT
 * ───────────────────────────────────────────────────
 * The single most dangerous function in this file is the pruner. Push services
 * return 404 and 410 for a subscription that is permanently gone - uninstalled
 * app, revoked permission, expired endpoint - and those rows are deleted,
 * because a table full of dead endpoints makes every future send slower for
 * nothing.
 *
 * They return 401 and 403 when the VAPID credentials are wrong. That is a
 * deployment mistake, it affects EVERY row equally, and pruning on it would
 * delete the entire subscriber list on the first scan after a bad environment
 * variable. So the two are kept strictly apart: `gone` prunes, `fault` is
 * reported and changes nothing. Getting this backwards is unrecoverable -
 * there is no way to ask people to subscribe again.
 *
 * IT IS BOUNDED IN TIME, BECAUSE THE RUN SUMMARY IS WRITTEN AFTER IT
 * ─────────────────────────────────────────────────────────────────
 * `finishRun` runs after the notifiers. A send round that overran the
 * function's 60s limit would therefore not merely lose notifications, it would
 * leave the run row unfinished and the dashboard showing a scan that hung. So
 * the round has a wall-clock deadline and stops cleanly when it is reached,
 * reporting what it skipped rather than racing the platform.
 */
/**
 * web-push 4 is an ES module with named exports and no default, so these are
 * imported by name. The library is here rather than hand-rolled because the
 * payload encryption is ECDH over P-256 into HKDF into AES-128-GCM with a
 * VAPID ES256 JWT on top, and a subtle mistake in any of that does not throw -
 * it produces a notification that silently never appears on the device.
 */
import { sendNotification as webpushSend } from 'web-push';
import {
  deletePushSubs,
  listPushSubs,
  markPushResults,
  prunePushJunk,
} from './db.mjs';

/** How long one send may take. A push service that slow is having an outage. */
const SEND_TIMEOUT_MS = 5000;

/**
 * How long a whole round may take, across every subscriber and every event.
 *
 * Sized against the 60s function limit with a scan's own work (10-20s) and
 * Telegram ahead of it: 15s leaves room for `finishRun` to still be written.
 */
const ROUND_BUDGET_MS = 15_000;

/** Sends in flight at once. Enough to be quick, few enough to not look like a flood. */
const CONCURRENCY = 12;

/**
 * How many rounds a never-working subscription survives.
 *
 * A fabricated endpoint fails DNS, which has no status code, so it classifies
 * as 'soft' and would be retried for ever - see prunePushJunk. Ten rounds is
 * generous for anything real, which would have to fail ten consecutive scans
 * having never once succeeded.
 */
const JUNK_AFTER_FAILURES = 10;

/**
 * Read the VAPID configuration, or decide there is none.
 *
 * All three are required and none has a default, matching `notifyConfig`: a
 * half-configured notifier must be OFF rather than throwing on every scan.
 * This is an addition to the system, not a prerequisite for it.
 *
 * The subject is a mailto: or https: URL identifying the sender - push
 * services require it and some will refuse a send without one. It is not a
 * secret.
 */
export function pushConfig(env = process.env) {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) {
    return { enabled: false, publicKey: null, privateKey: null, subject: null };
  }
  return { enabled: true, publicKey, privateKey, subject };
}

/** "EUR/USD" -> "EURUSD", mirroring pairToSlug so a tap lands on the pair page. */
const slugOf = (symbol) => String(symbol ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();

/** Prices at the pair's own precision. Mirrors priceOf in notify.mjs. */
const priceOf = (symbol, v) =>
  v === null || v === undefined || !Number.isFinite(Number(v))
    ? '—'
    : Number(v).toFixed(String(symbol).includes('JPY') ? 3 : 5);

const pipText = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)} pips`;
};

const sideOf = (direction) => (String(direction).toUpperCase() === 'LONG' ? 'BUY' : 'SELL');

/**
 * One event as a notification.
 *
 * DELIBERATELY NOT THE TELEGRAM TEXT. A signal on Telegram is twenty lines
 * with rules and a risk warning, which is right for a channel somebody scrolls
 * and useless on a lock screen that shows one line of title and two of body.
 * So each event is written twice, for the two places it is read.
 *
 * `tag` is what stops duplicates. A notification with a tag REPLACES an
 * earlier one carrying the same tag instead of stacking, so the tag is keyed
 * to the event - signal id plus what happened - rather than to the pair: TP1
 * and TP2 on one trade are two things worth seeing, a re-sent TP1 is not.
 */
export function formatPush(event) {
  if (event.kind === 'signal') {
    const row = event.row;
    const bits = [`Entry ${priceOf(row.symbol, row.entry)}`, `Stop ${priceOf(row.symbol, row.stop_loss)}`];
    const targets = Array.isArray(row.targets) ? row.targets : [];
    if (targets.length > 0) bits.push(`TP1 ${priceOf(row.symbol, targets[0])}`);
    return {
      title: `🚨 ${sideOf(row.direction)} ${row.symbol}`,
      body: bits.join(' · '),
      tag: `signal:${row.id}`,
      url: `/pair/${slugOf(row.symbol)}`,
    };
  }

  if (event.kind === 'breakEven') {
    const t = event.trade;
    return {
      title: `🔒 ${t.symbol} — stop at break-even`,
      body: `Now ${priceOf(t.symbol, t.break_even_stop)}. This trade can no longer lose.`,
      tag: `be:${t.id}`,
      url: `/pair/${slugOf(t.symbol)}`,
    };
  }

  if (event.kind === 'target') {
    const t = event.trade;
    const n = event.targetsHit;
    const banked = pipText(t.banked_pips);
    const left = event.total - n;
    return {
      title: `✅ ${t.symbol} — TP${n} banked`,
      body: [banked, left > 0 ? `Still running for TP${n + 1}.` : 'All targets banked.']
        .filter(Boolean)
        .join(' · '),
      tag: `tp:${t.id}:${n}`,
      url: `/pair/${slugOf(t.symbol)}`,
    };
  }

  /**
   * A test notification, sent from the admin page.
   *
   * PUSH-ONLY, and the one event kind the scanner never emits - it exists so
   * somebody can answer "is push actually working?" without waiting for a
   * trade. It is worded so that it is unmistakably a test even if it reaches
   * every subscriber, because it does: there is no way to push to one person,
   * and a realistic-looking fake signal going out to a live audience is not a
   * mistake worth being able to make.
   */
  if (event.kind === 'test') {
    return {
      title: '\u{1F514} Ichialgo \u2014 test notification',
      body: 'Push is working. This is not a signal.',
      tag: `test:${event.at ?? Date.now()}`,
      url: '/',
    };
  }

  if (event.kind === 'resolution') {
    const t = event.trade;
    const result = String(event.outcome.result);
    const won = result.startsWith('tp');
    const banked = pipText(event.outcome.resultPips ?? t.result_pips);
    const head = won
      ? `✅ ${t.symbol} closed — WIN`
      : result === 'be'
        ? `⚪ ${t.symbol} closed — break-even`
        : result === 'expired'
          ? `⚪ ${t.symbol} expired`
          : `🛑 ${t.symbol} closed — stop loss`;
    return {
      title: head,
      body: [result.toUpperCase(), banked].filter(Boolean).join(' · '),
      tag: `close:${t.id}`,
      url: `/pair/${slugOf(t.symbol)}`,
    };
  }

  return null;
}

/**
 * Classify a failed send.
 *
 * Read the file header before changing this. `gone` deletes a row; everything
 * else must not.
 */
export function classifyPushError(statusCode) {
  const code = Number(statusCode);
  // The push service says this subscription will never work again.
  if (code === 404 || code === 410) return 'gone';
  // Our problem, identical for every subscriber: bad VAPID keys, a malformed
  // request, a payload over the 4KB limit. Reported, never pruned.
  if (code === 400 || code === 401 || code === 403 || code === 413) return 'fault';
  // Rate limited or the service is unwell. Try again next scan.
  return 'soft';
}

/**
 * Send one notification to one subscription.
 *
 * Never throws: a send is one subscriber's problem and must not take down a
 * round, let alone a scan.
 */
export async function sendOnePush(sub, payload, cfg, deps = {}) {
  const send = deps.sendNotification ?? webpushSend;
  try {
    await send(
      {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
      },
      JSON.stringify(payload),
      {
        TTL: deps.ttl ?? 1800,
        timeout: deps.timeoutMs ?? SEND_TIMEOUT_MS,
        vapidDetails: {
          subject: cfg.subject,
          publicKey: cfg.publicKey,
          privateKey: cfg.privateKey,
        },
      },
    );
    return { ok: true, endpoint: sub.endpoint };
  } catch (err) {
    const status = err?.statusCode;
    return {
      ok: false,
      endpoint: sub.endpoint,
      how: classifyPushError(status),
      error: `${status ?? 'no status'}: ${String(err?.body || err?.message || err).slice(0, 120)}`,
    };
  }
}

/**
 * Push every event to every subscriber.
 *
 * Returns a summary shaped like `notify`'s, so the run log reads the same way
 * for both channels and a dashboard can treat them alike.
 *
 * The work is (events x subscribers) sends, run through a small pool and
 * stopped at the deadline. Ordering does not matter here - unlike Telegram,
 * where one channel reads in sequence, each subscriber gets their own
 * notifications and nobody can observe the interleaving.
 */
export async function pushAll(events, env = process.env, deps = {}) {
  const cfg = deps.config ?? pushConfig(env);
  if (!cfg.enabled) return { enabled: false, subscribers: 0, sent: 0, failed: 0, pruned: 0 };

  const payloads = events.map(formatPush).filter(Boolean);
  if (payloads.length === 0) {
    return { enabled: true, subscribers: 0, sent: 0, failed: 0, pruned: 0 };
  }

  const subs = await (deps.listPushSubs ?? listPushSubs)(env);
  if (subs.length === 0) {
    return { enabled: true, subscribers: 0, sent: 0, failed: 0, pruned: 0 };
  }

  /** Every (subscriber, notification) pair, as a flat queue the pool drains. */
  const jobs = [];
  for (const payload of payloads) for (const sub of subs) jobs.push({ sub, payload });

  const deadline = (deps.now ?? Date.now)() + (deps.budgetMs ?? ROUND_BUDGET_MS);
  const nowOf = deps.now ?? Date.now;

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  const gone = new Set();
  const soft = new Set();
  const ok = new Set();
  const errors = [];
  let next = 0;

  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= jobs.length) return;
      if (nowOf() >= deadline) {
        // Out of time. Count what is left and stop - an overrun would cost the
        // run summary, which matters more than one round of notifications.
        skipped += jobs.length - i;
        next = jobs.length;
        return;
      }
      const { sub, payload } = jobs[i];
      // A subscription already known to be gone in this round: no point
      // sending it the rest of the events.
      if (gone.has(sub.endpoint)) continue;

      // eslint-disable-next-line no-await-in-loop -- this IS the pool's turn
      const res = await sendOnePush(sub, payload, cfg, deps);
      if (res.ok) {
        sent++;
        ok.add(sub.endpoint);
        continue;
      }
      failed++;
      if (res.how === 'gone') gone.add(sub.endpoint);
      else if (res.how === 'soft') soft.add(sub.endpoint);
      if (res.error && !errors.includes(res.error) && errors.length < 3) errors.push(res.error);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));

  // A subscriber that accepted one event and failed another is working; the
  // failure was about that send, not about them.
  for (const e of ok) {
    gone.delete(e);
    soft.delete(e);
  }

  let pruned = 0;
  if (gone.size > 0) pruned = await (deps.deletePushSubs ?? deletePushSubs)([...gone], env);
  if (ok.size > 0 || soft.size > 0) {
    await (deps.markPushResults ?? markPushResults)({ ok: [...ok], soft: [...soft] }, env);
  }
  // After the counters are written, not before: a row reaching the threshold
  // on THIS round should go now rather than live until the next one.
  if (soft.size > 0) {
    pruned += await (deps.prunePushJunk ?? prunePushJunk)(JUNK_AFTER_FAILURES, env);
  }

  return {
    enabled: true,
    subscribers: subs.length,
    sent,
    failed,
    pruned,
    ...(skipped > 0 ? { skipped } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}
