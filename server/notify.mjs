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
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)} pip`;
};

const ENTRY_LABEL = { breakout: 'KUMO BREAK', pullback: 'PULLBACK', retest: 'KUMO RETEST' };

/**
 * A new signal, as a message.
 *
 * Deliberately PLAIN TEXT — no Markdown, no HTML parse_mode. Telegram
 * rejects a whole message whose markup it cannot parse, so a stray
 * underscore or asterisk in a future field would not garble the message, it
 * would silently fail to deliver it. Nothing here needs bold enough to risk
 * that.
 *
 * `row` is the database row shape built by `signalRow`, so this formats what
 * was actually STORED rather than what the detector said — if those ever
 * disagree, the message matches the history page.
 */
export function formatSignal(row) {
  const dir = String(row.direction).toUpperCase();
  const mark = dir === 'LONG' ? '🟢' : '🔴';
  const kind = ENTRY_LABEL[row.entry_type] ?? String(row.entry_type ?? '').toUpperCase();
  const targets = Array.isArray(row.targets) ? row.targets : [];

  const lines = [
    `${mark} ${row.symbol} ${dir}${kind ? ` · ${kind}` : ''}`,
    `entry ${priceOf(row.symbol, row.entry)}`,
    `SL    ${priceOf(row.symbol, row.stop_loss)}  (${pipText(-Math.abs(Number(row.stop_pips)))})`,
  ];
  if (targets.length > 0) {
    lines.push(`TP    ${targets.map((t) => priceOf(row.symbol, t)).join(' / ')}`);
    lines.push('a third of the position at each');
  }
  if (row.break_even !== null && row.break_even !== undefined) {
    lines.push(`BE    stop to ${priceOf(row.symbol, row.break_even_stop)} once price reaches ${priceOf(row.symbol, row.break_even)}`);
  }
  lines.push(`${row.timeframe} · ${new Date(Number(row.bar_time) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  return lines.join('\n');
}

/**
 * A trade that closed.
 *
 * Worth sending because it is the half that closes the loop: without it the
 * only thing that ever arrives is an opening, and a phone full of entries
 * with no outcomes is how you lose track of what you are actually in.
 *
 * Every `tp*` is a win — a banked target cannot be given back — so TP1 with
 * the remainder stopped is reported as a win, not as a mixed result.
 */
export function formatResolution(trade, outcome) {
  const result = String(outcome.result);
  const won = result.startsWith('tp');
  const mark = won ? '✅' : result === 'be' ? '⚪' : '🔴';
  const label = won
    ? `${result.toUpperCase()}${result === 'tp3' ? ' — all three banked' : ' banked'}`
    : result === 'be'
      ? 'stopped at break-even'
      : result === 'expired'
        ? 'expired'
        : 'stopped out';
  return [
    `${mark} ${trade.symbol} ${String(trade.direction).toUpperCase()} · ${label}`,
    `${pipText(outcome.resultPips)} · closed at ${priceOf(trade.symbol, outcome.exitPrice)}`,
  ].join('\n');
}

/**
 * A target banked on a trade that is still running.
 *
 * Worth its own message, and arguably the most useful one the system
 * sends: it is the moment a trade stops being able to lose. A banked
 * target cannot be given back, so "TP2 banked" means two thirds of the
 * position is out in profit and the rest is riding a stop that the
 * break-even rule has long since moved. Hearing that only at the close
 * would mean hearing it hours late, or never, if the last third drifts.
 */
export function formatProgress(trade, targetsHit, totalTargets) {
  const left = totalTargets - targetsHit;
  return [
    `🎯 ${trade.symbol} ${String(trade.direction).toUpperCase()} · TP${targetsHit} banked`,
    left > 0
      ? `${targetsHit} of ${totalTargets} targets out · still running for TP${targetsHit + 1}`
      : `${targetsHit} of ${totalTargets} targets out`,
  ].join('\n');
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
