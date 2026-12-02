/**
 * The bot's command side: /stats_daily and /stats_weekly.
 *
 * WHY A WEBHOOK AND NOT POLLING
 * ─────────────────────────────
 * Long polling needs a process that stays alive, which a serverless
 * deployment does not have. So Telegram pushes each update to a route here
 * instead, and that route has to answer quickly — Telegram retries an
 * update it does not get a prompt 200 for, which would double-send a reply.
 * Every answer below is built from the database alone; nothing in this file
 * fetches a candle.
 *
 * WHAT COUNTS AS A PERIOD IS NOT DECIDED HERE
 * ───────────────────────────────────────────
 * `periodRange` and `buildPeriod` come from the strategy bundle, which is
 * the same code the admin results image runs. If the bot counted rows
 * itself, the two would answer the same question differently the first time
 * either changed — and the group would be told one number while the image
 * showed another.
 */
import { buildPeriod, periodLabel, periodRange } from './strategy.bundle.mjs';
import { periodRows } from './db.mjs';
import { notifyConfig, sendTelegram } from './notify.mjs';

/**
 * The clock the stats are reported against.
 *
 * UTC, and said so in the message. The forex day has no single local
 * midnight and the server has no idea where a reader is, so a number
 * labelled "today" without a zone is a number that is wrong for somebody.
 */
const ZONE = 'UTC';

/** Commands this bot answers. Anything else is ignored in silence. */
export const COMMANDS = ['/stats_daily', '/stats_weekly'];

const signed = (v, digits = 1) =>
  `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

/**
 * Pull the command out of a message.
 *
 * Telegram appends the bot's username when a command is addressed in a
 * group (`/stats_daily@ichialgo_bot`), and that form is the only one some
 * group settings deliver — so both are accepted. Only a command at the
 * START of the message counts: a bot that reacted to the word anywhere in a
 * sentence would answer people talking ABOUT it.
 */
export function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const first = text.trim().split(/\s+/)[0] ?? '';
  const bare = first.split('@')[0]?.toLowerCase() ?? '';
  return COMMANDS.includes(bare) ? bare : null;
}

/**
 * The stats message.
 *
 * Trades is the whole count and the split adds up to it, including any
 * trade that expired unmeasured — a breakdown that does not reconcile with
 * its own total is worse than no breakdown, because a reader will trust it.
 *
 * A trade is counted on the day it first banks something, and the pips it
 * makes afterwards are credited to the days it makes them on. So a period
 * can carry pips while counting no trades — a position that banked TP1
 * yesterday and TP2 today is one trade, yesterday's. That reads as a
 * contradiction unless it is said out loud, so it is.
 */
export function formatStats(period, result, label) {
  const lines = [
    `\u{1F4CA} ${period === 'day' ? 'DAILY' : 'WEEKLY'} STATS`,
    label,
    '',
    `Trades: ${result.trades}`,
    `Pips: ${signed(result.totalPips)}`,
  ];
  if (result.trades > 0) {
    lines.push(
      '',
      `✅ TP: ${result.tp}`,
      `\u{1F6D1} SL: ${result.sl}`,
      `⚪ BE: ${result.be}`,
    );
    // Only shown when it happened, so the usual message stays three lines.
    if (result.expired > 0) lines.push(`❔ Expired: ${result.expired}`);
  } else if (result.totalPips !== 0) {
    lines.push('', 'From trades counted on an earlier day.');
  } else {
    lines.push('', 'Nothing moved in this period.');
  }
  lines.push('', `Times are ${ZONE}.`);
  return lines.join('\n');
}

/**
 * Answer one command. Returns the text to send, or null for "not for us".
 *
 * `now` is injectable so the window can be tested without waiting for a
 * particular day.
 */
export async function answer(command, { env = process.env, now = Date.now() } = {}) {
  if (command !== '/stats_daily' && command !== '/stats_weekly') return null;
  const period = command === '/stats_daily' ? 'day' : 'week';

  const { from, to } = periodRange(period, now);
  const rows = await periodRows(from, to, env);
  const result = buildPeriod(rows, { period, anchor: now });
  return formatStats(period, result, periodLabel(period, now));
}

/**
 * Handle a Telegram update. Never throws: a webhook that 500s is retried,
 * and a retry would post the same reply twice.
 *
 * Replies go to the chat the command came from, not to the configured
 * signal chat — otherwise asking in a private message would answer in the
 * group, and anyone could make the bot post there.
 */
export async function handleUpdate(update, { env = process.env, now = Date.now(), deps = {} } = {}) {
  const message = update?.message ?? update?.channel_post;
  const chatId = message?.chat?.id;
  const command = parseCommand(message?.text);
  if (!command || chatId === undefined) return { handled: false };

  let text;
  try {
    text = await answer(command, { env, now });
  } catch (err) {
    // The command was ours and the database refused. Say so rather than
    // leaving a silence that looks like the bot being down.
    text = `Could not read the stats: ${err?.message || err}`;
  }
  if (text === null) return { handled: false };

  const cfg = deps.config ?? notifyConfig(env);
  if (!cfg.enabled) return { handled: true, sent: false, reason: 'no notifier configured' };

  const res = await sendTelegram(text, { ...cfg, chatId }, deps);
  return { handled: true, sent: res.ok, command, ...(res.ok ? {} : { error: res.error }) };
}
