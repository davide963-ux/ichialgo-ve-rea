/**
 * Tell somebody a signal happened.
 *
 * A signal has a shelf life of about one bar. Now that the scanner runs on
 * time (see .github/workflows/scan.yml and src/lib/scanHealth.ts), the
 * remaining gap is delivery: the only way to learn about a trade is to have
 * the tab open and happen to look at the header. For a 30-minute system that
 * is a coin flip, and every miss is an entry at a price that no longer
 * exists.
 *
 * WHY THIS FIRES ON *INSERT* AND NOT ON DETECTION
 * ───────────────────────────────────────────────
 * The single most important line in this file is the one that is not here.
 * Every run re-reads the last SCAN_LOOKBACK_BARS closed bars — 48 by
 * default, 24 hours on 30M — and re-detects every signal in that window. A
 * notifier hung off the detector would therefore re-announce up to a day of
 * old signals on every single run.
 *
 * `recordSignals` returns the ids the database ACTUALLY inserted, because
 * `on conflict (id) do nothing ... returning id` returns only genuinely new
 * rows. That set — not the detector's output — is what gets announced. A
 * catch-up run that re-sees yesterday's signal inserts nothing and so says
 * nothing.
 *
 * "FIRE AND FORGET" IS A LIE ON SERVERLESS, SO THESE ARE AWAITED
 * ─────────────────────────────────────────────────────────────
 * The obvious design is to kick the HTTP call off and not wait. On Vercel
 * that silently does nothing: the moment the handler returns, the instance
 * is frozen and any un-awaited promise is abandoned, usually before the TCP
 * connection is even established. So each send IS awaited — but under a
 * short timeout, and with every error swallowed, so the cost of a slow or
 * broken notifier is bounded and never reaches the scan.
 *
 * A BROKEN NOTIFIER MUST NOT BE SILENT EITHER
 * ───────────────────────────────────────────
 * Swallowing the error is right for the scan and wrong for the operator: a
 * notifier that stopped working looks exactly like a market with no setups,
 * which is the failure the heartbeat work existed to kill. So failures are
 * counted and returned, and the scanner puts them in the run log.
 */

/** How long one send may take before it is abandoned. */
const SEND_TIMEOUT_MS = 4000;

/**
 * Read the configuration, or decide there is none.
 *
 * Both values are required and neither has a default. A notifier that is
 * half-configured must be OFF rather than erroring on every scan: this is
 * an addition to the system, not a prerequisite for it, exactly like the
 * database.
 */
export function notifyConfig(env = process.env) {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!botToken || !chatId) return { enabled: false, botToken: null, chatId: null };
  return { enabled: true, botToken, chatId };
}

/**
 * Prices, to the precision the pair is quoted in.
 *
 * A yen pair moves in 0.01 and everything else in 0.0001, so one shared
 * number of decimals would either truncate EUR/USD or pad USD/JPY with two
 * meaningless zeros. This mirrors `pipSize` in the strategy rather than
 * importing it, because the strategy bundle is built from TypeScript during
 * the build and this file has to work before it exists.
 */
export const priceOf = (symbol, v) =>
  v === null || v === undefined || !Number.isFinite(Number(v))
    ? '—'
    : Number(v).toFixed(String(symbol).includes('JPY') ? 3 : 5);

const pipText = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  // A real minus sign, not a hyphen: these are read on a phone.
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)} pips`;
};

/** How the entry reads in a message. */

/** A rule in the message's own width. */
const RULE = '\u2501'.repeat(18);

/** Medals, so a reader can tell the targets apart at a glance. */
const MEDALS = ['\ud83e\udd47', '\ud83e\udd48', '\ud83e\udd49'];

/**
 * Timeframes in the convention a trader reads: H1, not 1H.
 *
 * The app stores them the other way round and always has — changing that
 * would touch the router, the fixtures and every stored row — so the flip
 * happens here, at the one place a person sees them.
 */
const TF_LABEL = { '30M': 'M30', '1H': 'H1', '4H': 'H4', '1D': 'D1' };
const timeframeOf = (tf) => TF_LABEL[tf] ?? String(tf ?? '');

/**
 * How long one bar lasts, so an age can start when the TRADE did.
 *
 * A row's `bar_time` is the bar's OPEN. The trade does not exist then: the
 * signal fires when that bar CLOSES, and the entry on the published ticket
 * is that closing price. Dating a trade from the open overstates its age by
 * a whole bar before anything is even rounded.
 *
 * Kept local, mirroring TF_LABEL, rather than imported from the strategy
 * bundle: this module has no imports and formatting a message should not
 * be the thing that drags the detector into the notifier.
 */
const TF_SECONDS = { '30M': 1800, '1H': 3600, '4H': 14400, '1D': 86400 };

/**
 * How long ago, in words.
 *
 * ROUNDS DOWN, ALWAYS. The previous version rounded to the nearest hour,
 * so 50 minutes read "1h ago" and anything under 30 minutes read "just
 * now" — a trade published 20 minutes earlier was reported as an hour old,
 * which is the kind of small wrongness that makes a reader doubt the
 * figures beside it. Overstating an age is never the safe direction: it is
 * the difference between "this just fired" and "this has been running a
 * while", and people act on that.
 *
 * Minutes below the hour, because on a 30-minute strategy the first hour
 * is where every decision happens.
 */
export function ageText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return 'just now';
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest === 0 ? `${hours}h ago` : `${hours}h ${rest}m ago`;
  }
  return `${Math.floor(hours / 24)}d ago`;
}

/** BUY / SELL rather than LONG / SHORT, which is how a signal reads. */
const sideOf = (direction) => (String(direction).toUpperCase() === 'LONG' ? 'BUY' : 'SELL');
const markOf = (direction) => (String(direction).toUpperCase() === 'LONG' ? '\ud83d\udfe2' : '\ud83d\udd34');

/**
 * Reward against risk, from the levels actually on the ticket.
 *
 * Measured to the FURTHEST target, because that is the whole move the trade
 * is set up for. It is derived rather than stated: the targets sit at 1R, 2R
 * and 3R by configuration today, but a message that hardcoded "1:3" would go
 * on saying it after someone changed the configuration.
 */
export function riskReward(entry, stop, targets) {
  const risk = Math.abs(Number(entry) - Number(stop));
  const list = Array.isArray(targets) ? targets.map(Number).filter(Number.isFinite) : [];
  const furthest = list.length > 0 ? list[list.length - 1] : null;
  if (!Number.isFinite(risk) || risk === 0 || furthest === null) return null;
  const r = Math.abs(furthest - Number(entry)) / risk;
  if (!Number.isFinite(r)) return null;
  // One decimal, but no trailing '.0' — "1:3" reads better than "1:3.0".
  return `1:${r.toFixed(1).replace(/\.0$/, '')}`;
}

/**
 * A new signal, in the template the group reads.
 *
 * JUST THE TICKET. It used to carry a banner, the timeframe, the
 * risk/reward, the strategy name, the date and a risk warning, which is
 * about twenty lines for six numbers — and on a phone the prices were
 * below the fold while every word above them was the same on every signal.
 * Anything that never changes from one message to the next is not
 * information, it is furniture, and it was pushing the only part anyone
 * acts on off the screen. What is left is the pair, the side, the entry,
 * the stop and the three targets, then a rule to separate it from the
 * next message.
 *
 * Nothing was LOST by cutting them: the timeframe and the entry type are
 * on the history page, the risk/reward is 1:3 on every signal by
 * construction, and the date is the message's own timestamp in Telegram.
 *
 * Deliberately PLAIN TEXT — no Markdown, no HTML parse_mode. Telegram
 * rejects a whole message whose markup it cannot parse, so a stray
 * underscore or asterisk in a future field would not garble the message, it
 * would silently fail to deliver it. The structure comes from emoji and the
 * rule instead, which cannot fail that way.
 *
 * `row` is the database row shape built by `signalRow`, so this formats what
 * was actually STORED rather than what the detector said — if those ever
 * disagree, the message matches the history page.
 */
export function formatSignal(row) {
  const targets = Array.isArray(row.targets) ? row.targets : [];

  const lines = [
    `\ud83d\udcca Pair: ${row.symbol}`,
    `${markOf(row.direction)} Direction: ${sideOf(row.direction)}`,
    '',
    `\ud83c\udfaf Entry: ${priceOf(row.symbol, row.entry)}`,
    `\ud83d\uded1 Stop loss: ${priceOf(row.symbol, row.stop_loss)}`,
  ];

  if (targets.length > 0) {
    lines.push('');
    targets.forEach((t, i) => {
      lines.push(`${MEDALS[i] ?? '\ud83c\udfaf'} TP${i + 1}: ${priceOf(row.symbol, t)}`);
    });
  }

  lines.push('', RULE);
  return lines.join('\n');
}

/**
 * The stop has moved to break-even.
 *
 * What it is worth saying: from here the trade cannot take money off the
 * table. Anyone following it can stop watching their stop, which is the
 * thing people actually sit over. It is not a result, so it is deliberately
 * quieter than a target message — no medal, no pip figure, because nothing
 * has been banked.
 *
 * The locked stop is quoted at its real price rather than described as
 * "entry": the rule moves it a pip or so PAST the entry so the scratch
 * covers the spread instead of paying it, and saying "break-even" while the
 * stop sits somewhere else is the kind of small lie that costs trust.
 */
export function formatBreakEven(trade) {
  return [
    '\ud83d\udd12 STOP MOVED TO BREAK-EVEN',
    '',
    `\ud83d\udcca Pair: ${trade.symbol}`,
    `${markOf(trade.direction)} Direction: ${sideOf(trade.direction)}`,
    `\ud83c\udfaf Entry: ${priceOf(trade.symbol, trade.entry)}`,
    `\ud83d\udee1 New stop: ${priceOf(trade.symbol, trade.break_even_stop)}`,
    '',
    'This trade can no longer lose. Targets unchanged.',
  ].join('\n');
}

/**
 * A target banked on a trade that is still running.
 *
 * Arguably the most useful message the system sends: it is the moment a
 * trade stops being able to lose. A banked target cannot be given back, so
 * "TP2 banked" means the trade is already a winner and the rest is riding a
 * stop the break-even rule has long since moved. Hearing it only at the
 * close would mean hearing it hours late, or never, if the last third
 * drifts.
 */
export function formatProgress(trade, targetsHit, totalTargets) {
  const left = totalTargets - targetsHit;
  const medal = MEDALS[targetsHit - 1] ?? '\ud83c\udfaf';
  const lines = [
    '\u2705 TARGET HIT',
    '',
    `\ud83d\udcca Pair: ${trade.symbol}`,
    `${markOf(trade.direction)} Direction: ${sideOf(trade.direction)}`,
    `${medal} TP${targetsHit} banked${
      trade.banked_pips === null || trade.banked_pips === undefined
        ? ''
        : ` \u00b7 ${pipText(trade.banked_pips)}`
    }`,
  ];
  lines.push('', left > 0 ? `Still running for TP${targetsHit + 1}.` : 'All targets banked.');
  return lines.join('\n');
}

/**
 * A trade that closed.
 *
 * The half that closes the loop: without it the only thing that ever
 * arrives is an opening, and a phone full of entries with no outcomes is
 * how you lose track of what you are actually in.
 *
 * Every `tp*` is a win — a banked target cannot be given back — so TP1 with
 * the remainder stopped is reported as a win, not as a mixed result.
 */
export function formatResolution(trade, outcome) {
  const result = String(outcome.result);
  const won = result.startsWith('tp');
  const n = won ? Number(result.slice(2)) : 0;
  /**
   * A cut: closed behind entry at a price of someone's choosing, before the
   * stop was reached. Stored as 'sl' because it is a losing trade, but it
   * must not be ANNOUNCED as one — the stop was published as a number, and
   * "STOP LOSS" beside a smaller pip figure is a mismatch any reader can
   * check in a glance. The same reasoning as the profit side below.
   */
  const cut = !won && result === 'sl' && outcome.atOwnPrice === true;
  const header = won
    ? '\u2705 TRADE CLOSED \u2014 WIN'
    : cut
      ? '\u26a0\ufe0f TRADE CLOSED EARLY'
      : result === 'be'
        ? '\u26aa TRADE CLOSED \u2014 BREAK-EVEN'
        : result === 'expired'
          ? '\u26aa TRADE EXPIRED'
          : '\ud83d\uded1 TRADE CLOSED \u2014 STOP LOSS';

  /**
   * `atOwnPrice` is a close taken in profit at a price of someone's
   * choosing, short of the next target. It is stored as an ordinary tp<n>,
   * but it must not be ANNOUNCED as one: TP1 was published as a number, and
   * "TP1 banked" beside a smaller pip figure is a mismatch any reader can
   * check in a glance.
   */
  const label = won && outcome.atOwnPrice === true
    ? '\ud83c\udfaf Result: closed in profit'
    : won
    ? `${MEDALS[n - 1] ?? '\ud83c\udfaf'} Result: TP${n} banked${n === 3 ? ' \u2014 all targets' : ''}`
    : cut
      ? '\u2696\ufe0f Result: cut before the stop'
      : result === 'be'
        ? '\u2696\ufe0f Result: break-even'
        : result === 'expired'
          ? '\u2696\ufe0f Result: not observed'
          : '\ud83d\uded1 Result: stop loss';

  const lines = [
    header,
    '',
    `\ud83d\udcca Pair: ${trade.symbol}`,
    `${markOf(trade.direction)} Direction: ${sideOf(trade.direction)}`,
    label,
  ];
  if (result !== 'expired') {
    lines.push(`\ud83d\udcb0 ${pipText(outcome.resultPips)}`, `Closed at ${priceOf(trade.symbol, outcome.exitPrice)}`);
  } else {
    // No price and no pips: this system never saw how it ended, and a
    // number here would be an invention.
    lines.push('No exit price was observed for this trade.');
  }
  return lines.join('\n');
}

/**
 * Send one message. Resolves to `{ ok }`, or `{ ok: false, error }`.
 *
 * Never throws, never retries. A retry here would double the time the scan
 * is held open for a service that is already not answering, and the next
 * scan is minutes away — the right place to notice a dead notifier is the
 * run log, not a retry loop inside one run.
 *
 * WHY THE REASON IS CARRIED OUT AND NOT JUST SWALLOWED
 * ───────────────────────────────────────────────────
 * This used to return a bare false, which made every failure look the same
 * and left nothing to act on. Telegram's refusals are specific and each one
 * has a different fix — "chat not found" is the wrong id, "bot was kicked"
 * is membership, "not enough rights" is permissions, "Unauthorized" is the
 * token — so the description comes back with the failure. Swallowing the
 * error protects the SCAN; throwing away its reason only protects nobody.
 */
export async function sendTelegram(text, cfg, deps = {}) {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? SEND_TIMEOUT_MS);
  try {
    const res = await doFetch(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: cfg.chatId,
        text,
        // The message has no links, but a pair name must never be turned
        // into a preview card by a future edit.
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    if (res.ok) return { ok: true };
    /**
     * Telegram puts the real reason in a JSON body even on a 4xx, so the
     * status alone ("400") is the least useful part of the answer. Reading
     * it is itself wrapped: a refusal that is not JSON must not turn a
     * failed notification into a thrown exception.
     */
    let description = '';
    try {
      const body = await res.json();
      description = body?.description ? `: ${body.description}` : '';
    } catch {
      /* not JSON — the status will have to do */
    }
    return { ok: false, error: `HTTP ${res.status}${description}` };
  } catch (err) {
    // An abort reads as "This operation was aborted"; name it properly.
    return { ok: false, error: err?.name === 'AbortError' ? 'timed out' : `${err?.message || err}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send a batch, in order, and report how it went.
 *
 * Sequential rather than parallel. At most one message per scanned pair can
 * arrive in a single run (the detector allows one trade per pair), so this
 * is a handful of sends at the very worst, and sending them in order means
 * they arrive in the order they happened rather than in whatever order the
 * network settles.
 *
 * Returns `{ enabled, sent, failed }`, plus `errors` when anything failed:
 * the distinct reasons, capped at three, so a run log says WHY rather than
 * only how many. Never throws, and does nothing at all when the notifier is
 * not configured.
 *
 * `enabled` is in there because without it the report is ambiguous in
 * exactly the way this whole area of the code exists to prevent: {sent: 0,
 * failed: 0} would mean BOTH "switched off" and "switched on, nothing to
 * say", and those are a configuration problem and a quiet market
 * respectively. A run log that cannot tell them apart is the silent-failure
 * trap again, one level down.
 */
/**
 * Send a photo by URL, with the text as its caption.
 *
 * Telegram fetches the URL itself, so nothing is uploaded from here — which
 * is the point: rendering happens in a request that is allowed to be slow
 * instead of inside a webhook that is not.
 *
 * A caption is capped at 1024 characters by Telegram and the stats text is
 * far under, but it is truncated rather than trusted: a send refused for a
 * long caption would lose the numbers entirely, and the numbers matter more
 * than the last line of a message.
 */
export async function sendTelegramPhoto(photoUrl, caption, cfg, deps = {}) {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? SEND_TIMEOUT_MS);
  try {
    const res = await doFetch(`https://api.telegram.org/bot${cfg.botToken}/sendPhoto`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: cfg.chatId,
        photo: photoUrl,
        caption: String(caption ?? '').slice(0, 1024),
      }),
      signal: controller.signal,
    });
    if (res.ok) return { ok: true };
    let description = '';
    try {
      const body = await res.json();
      description = body?.description ? `: ${body.description}` : '';
    } catch {
      /* not JSON — the status will have to do */
    }
    return { ok: false, error: `HTTP ${res.status}${description}` };
  } catch (err) {
    const why = err?.name === 'AbortError' ? `timed out after ${deps.timeoutMs ?? SEND_TIMEOUT_MS}ms` : (err?.message ?? String(err));
    return { ok: false, error: why };
  } finally {
    clearTimeout(timer);
  }
}

export async function notify(messages, env = process.env, deps = {}) {
  const cfg = deps.config ?? notifyConfig(env);
  if (!cfg.enabled) return { enabled: false, sent: 0, failed: 0 };
  if (messages.length === 0) return { enabled: true, sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;
  /** Distinct reasons, capped: a run log entry, not a stack of duplicates. */
  const errors = [];
  for (const text of messages) {
    // eslint-disable-next-line no-await-in-loop -- ordered delivery, see above
    const res = await sendTelegram(text, cfg, deps);
    if (res.ok) {
      sent++;
    } else {
      failed++;
      if (res.error && !errors.includes(res.error) && errors.length < 3) errors.push(res.error);
    }
  }
  return { enabled: true, sent, failed, ...(errors.length > 0 ? { errors } : {}) };
}

/**
 * One scanner event as Telegram text.
 *
 * The scanner keeps a single list of the things the database accepted, and
 * each notifier formats that list for itself (see server/push.mjs). This is
 * Telegram's half of that: a dispatcher over the four formatters above, so
 * adding a fifth kind of event cannot reach one channel and miss the other.
 */
export function telegramTextOf(event) {
  if (event.kind === 'signal') return formatSignal(event.row);
  if (event.kind === 'breakEven') return formatBreakEven(event.trade);
  if (event.kind === 'target') return formatProgress(event.trade, event.targetsHit, event.total);
  if (event.kind === 'resolution') return formatResolution(event.trade, event.outcome);
  return null;
}

/**
 * The trades running right now, for /open.
 *
 * NO LIVE PRICE, AND THAT IS DELIBERATE
 * ─────────────────────────────────────
 * An unrealised figure would be the nicest line here and it would cost a
 * Twelve Data call per pair on every /open, from a group that can type it
 * as often as it likes — against a budget that is already the binding
 * constraint on the scanner. So this reports what the database KNOWS: the
 * ticket as published, which targets have banked, and how long it has run.
 *
 * Everything here is a fact already announced to the same group, so the
 * message cannot contradict anything they were told earlier.
 */
export function formatOpenTrades(trades, now = Date.now()) {
  const list = Array.isArray(trades) ? trades : [];
  if (list.length === 0) {
    return ['📊 OPEN TRADES', '', 'Nothing running right now.'].join('\n');
  }

  const nowSeconds = Math.floor(now / 1000);
  const lines = [`📊 OPEN TRADES · ${list.length}`, ''];

  for (const t of [...list].sort((a, b) => Number(a.bar_time) - Number(b.bar_time))) {
    const targets = Array.isArray(t.targets) ? t.targets : [];
    const hit = Number(t.targets_hit ?? 0) || 0;
    // From the bar's CLOSE: that is when the signal fired and when the
    // published entry price was set, so it is when the trade began.
    const openedAt = Number(t.bar_time) + (TF_SECONDS[t.timeframe] ?? 0);
    const age = ageText(nowSeconds - openedAt);

    lines.push(`${markOf(t.direction)} ${t.symbol} · ${sideOf(t.direction)} · ${timeframeOf(t.timeframe)}`);
    lines.push(`🎯 Entry ${priceOf(t.symbol, t.entry)}  ·  🛑 Stop ${priceOf(t.symbol, t.break_even_stop ?? t.stop_loss)}`);
    if (targets.length > 0) {
      // A banked target is marked, so the message says what is already
      // safe rather than only what is still ahead.
      lines.push(
        targets
          .map((v, i) => `${i < hit ? '✅' : `TP${i + 1}`} ${priceOf(t.symbol, v)}`)
          .join('  ·  '),
      );
    }
    const banked = hit > 0 && t.banked_pips !== null && t.banked_pips !== undefined ? pipText(t.banked_pips) : null;
    const bits = [`opened ${age}`];
    if (hit > 0) bits.push(`TP${hit} banked${banked ? ` · ${banked}` : ''}`);
    // The stop having moved is the thing a follower most wants to know.
    else if (t.break_even_at) bits.push('stop at break-even');
    lines.push(bits.join('  ·  '));
    lines.push('');
  }

  lines.push('One trade per pair. Levels are as published.');
  return lines.join('\n').trimEnd();
}
