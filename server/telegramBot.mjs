/**
 * The bot's command side: /stats_daily, /stats_weekly, /monthly_stats and /open.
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
import { PERIOD_TITLE, buildPeriod, periodLabel, periodRange } from './strategy.bundle.mjs';
import { openTrades, periodRows } from './db.mjs';
import { formatOpenTrades, notifyConfig, sendTelegram, sendTelegramPhoto } from './notify.mjs';

/**
 * The clock the stats are reported against.
 *
 * UTC, and said so in the message. The forex day has no single local
 * midnight and the server has no idea where a reader is, so a number
 * labelled "today" without a zone is a number that is wrong for somebody.
 */
const ZONE = 'UTC';

/** The stats commands. The month answers to both word orders. */
const STATS = {
  '/stats_daily': 'day',
  '/stats_weekly': 'week',
  '/monthly_stats': 'month',
  '/stats_monthly': 'month',
};

/** Commands this bot answers. Anything else is ignored in silence. */
export const COMMANDS = [...Object.keys(STATS), '/open'];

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
export function parseCommand(text, now = Date.now()) {
  if (typeof text !== 'string') return null;
  const parts = text.trim().split(/\s+/);
  const bare = (parts[0] ?? '').split('@')[0]?.toLowerCase() ?? '';
  if (!COMMANDS.includes(bare)) return null;

  /**
   * An optional day: `/stats_daily 2026-12-01`, matching the admin page's
   * day chooser so a missed morning can be caught up.
   *
   * A malformed date is a REFUSAL, not a silent fall back to today. Someone
   * who typed a date wants that date, and quietly answering about today
   * while they read it as the first of December is the kind of wrong that
   * does not announce itself.
   */
  const on = parts[1];
  if (on === undefined) return { command: bare, on: null };

  /**
   * Only an argument that is TRYING to be a date is judged as one.
   *
   * "/stats_daily please" was always tolerated and still is — complaining
   * about a date nobody typed would be a regression dressed as strictness.
   * But "2026-13-45", "01-12-2026" and "2026/12/01" are all attempts, and
   * answering about today while the reader believes they asked for another
   * day is the failure worth refusing over.
   */
  if (!/^[\d][\d\-/.]*$/.test(on)) return { command: bare, on: null };
  const at = dayAnchor(on) ?? (STATS[bare] === 'month' ? monthAnchor(on, now) : null);
  if (at === null) return { command: bare, on: null, badDate: on };
  return { command: bare, on, anchor: at };
}

/**
 * Midday UTC on a YYYY-MM-DD, or null.
 *
 * Midday so no rounding can push the anchor into a neighbouring day, and
 * UTC because that is the zone every one of these messages is labelled
 * with. The round trip through Date catches the shapes Date.parse would
 * accept and roll over — '2026-13-45' is not December's problem.
 */
export function dayAnchor(on) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(on).trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = Date.UTC(y, mo - 1, d, 12, 0, 0);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return at;
}

/**
 * The last day of a YYYY-MM, or `now` while that month is still running.
 *
 * "/monthly_stats 2026-11" means all of November, and a month is reported up
 * to its anchor day, so the anchor has to be the end of it. Null for a month
 * that has not started: there is nothing to report and "0 trades" would read
 * as a result.
 */
export function monthAnchor(on, now = Date.now()) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(on).trim());
  if (!m) return null;
  const [y, mo] = [Number(m[1]), Number(m[2])];
  if (mo < 1 || mo > 12 || Date.UTC(y, mo - 1, 1) > now) return null;
  return Math.min(Date.UTC(y, mo, 0, 12, 0, 0), now);
}

/**
 * Where the image for a period lives.
 *
 * SITE_URL so a preview deployment posts its own images rather than
 * production's. Square because a chat shows it almost whole on a phone,
 * where portrait is cropped to a strip.
 */
/**
 * A short fingerprint of what the image will show.
 *
 * Telegram caches a photo by its URL and reuses it for ever — it does not
 * re-fetch and it does not honour Cache-Control. So an URL that depends only
 * on the date serves the FIRST picture ever drawn for that date, however
 * many trades close afterwards: the caption updates and the image does not,
 * which is exactly the bug.
 *
 * Keying the URL on the numbers instead means the URL changes the moment the
 * numbers do, so Telegram fetches a new photo; and when nothing has changed
 * the URL is identical and its cache is still used. FNV-1a over the figures
 * the image draws — short, stable, and no dependency.
 */
export function imageStamp(result) {
  const seed = JSON.stringify([
    result?.trades ?? 0,
    result?.wins ?? 0,
    result?.totalPips ?? 0,
    Array.isArray(result?.points) ? result.points.length : 0,
    result?.byPair ?? null,
  ]);
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export function imageUrl(period, anchor, env = process.env, stamp = null) {
  const base = String(env.SITE_URL ?? 'https://www.ichialgo.world').replace(/\/$/, '');
  const on = new Date(anchor).toISOString().slice(0, 10);
  const v = stamp ? `&v=${encodeURIComponent(stamp)}` : '';
  return `${base}/api/results?period=${period}&on=${on}&format=square${v}`;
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
    `\u{1F4CA} ${PERIOD_TITLE[period]} STATS`,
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
 * Answer one command. Returns `{ text, photo }`, or null for "not for us".
 *
 * `now` is injectable so the window can be tested without waiting for a
 * particular day. `anchor` overrides it when a date was typed.
 *
 * The photo is a URL, not bytes: Telegram fetches it, so the picture and
 * the caption are computed from the SAME anchor and cannot disagree about
 * which day they describe.
 */
export async function answer(
  command,
  { env = process.env, now = Date.now(), anchor = null, deps = {} } = {},
) {
  /**
   * What is running right now. No date argument and no picture: it is a
   * snapshot of the present, so an anchor would mean nothing and there is
   * no image to draw for it.
   */
  if (command === '/open') {
    const read = deps.openTrades ?? openTrades;
    return { text: formatOpenTrades(await read(env), now), photo: null };
  }

  const period = STATS[command];
  if (!period) return null;
  const at = anchor ?? now;

  const { from, to } = periodRange(period, at);
  // Injectable so the Telegram plumbing can be tested without a database;
  // the real query is exercised against Postgres in telegramStats.test.mjs.
  const read = deps.periodRows ?? periodRows;
  const rows = await read(from, to, env);
  const result = buildPeriod(rows, { period, anchor: at });
  return {
    text: formatStats(period, result, periodLabel(period, at)),
    // Same `result` the caption is built from, so the picture and the text
    // can never describe different numbers.
    photo: imageUrl(period, at, env, imageStamp(result)),
  };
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
  const parsed = parseCommand(message?.text, now);
  if (!parsed || chatId === undefined) return { handled: false };
  const { command, anchor = null, badDate } = parsed;

  const cfg = deps.config ?? notifyConfig(env);

  // A date that is not a date: say so instead of answering about today.
  if (badDate !== undefined) {
    if (!cfg.enabled) return { handled: true, sent: false, reason: 'no notifier configured' };
    const [shape, example] = STATS[command] === 'month' ? ['YYYY-MM', '2026-12'] : ['YYYY-MM-DD', '2026-12-01'];
    const res = await sendTelegram(
      `I do not know the date "${badDate}". Use ${command} ${shape}, for example ${command} ${example}.`,
      { ...cfg, chatId },
      deps,
    );
    return { handled: true, sent: res.ok, command, ...(res.ok ? {} : { error: res.error }) };
  }

  let out;
  try {
    out = await answer(command, { env, now, anchor, deps });
  } catch (err) {
    // The command was ours and the database refused. Say so rather than
    // leaving a silence that looks like the bot being down.
    out = { text: `Could not read the stats: ${err?.message || err}`, photo: null };
  }
  if (out === null) return { handled: false };

  if (!cfg.enabled) return { handled: true, sent: false, reason: 'no notifier configured' };

  /**
   * The picture is the nicer answer and the text is the one that must
   * arrive. So the photo is tried first with the numbers as its caption,
   * and ANY failure — a render that broke, a URL Telegram could not fetch,
   * a timeout — falls back to sending the text on its own.
   *
   * Silence is the one outcome a daily post must never have.
   */
  if (out.photo) {
    const shot = await sendTelegramPhoto(out.photo, out.text, { ...cfg, chatId }, deps);
    if (shot.ok) return { handled: true, sent: true, command, photo: true };
    console.warn(`telegram photo failed, falling back to text: ${shot.error}`);
  }

  const res = await sendTelegram(out.text, { ...cfg, chatId }, deps);
  return {
    handled: true,
    sent: res.ok,
    command,
    photo: false,
    ...(res.ok ? {} : { error: res.error }),
  };
}
