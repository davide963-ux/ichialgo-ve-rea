/**
 * Which trading session a signal fired in.
 *
 * WHY THE BOUNDARIES ARE NOT HARD-CODED UTC HOURS
 * ───────────────────────────────────────────────
 * "London is 08:00–17:00 UTC" is true for about five months of the year.
 * London, New York and Sydney all keep daylight saving, on three different
 * calendars, and Tokyo keeps none — so a fixed UTC table silently mislabels
 * every trade for weeks at a time, twice a year, and the error is invisible
 * because the numbers still look plausible.
 *
 * So each session is defined in ITS OWN city's local time and the boundary
 * is asked of the clock there. `Intl.DateTimeFormat` with a `timeZone` knows
 * the DST rules and keeps them up to date; nothing here has to.
 *
 * ONE SESSION PER TRADE, BY LIQUIDITY
 * ───────────────────────────────────
 * The sessions genuinely overlap — that is the point of them — so a bar can
 * be inside two or three at once and a trade would be counted more than
 * once. Each trade gets exactly ONE label, chosen by which market dominates
 * at that hour: the London/New York overlap first, because it is the busiest
 * window of the day and deserves to be read on its own rather than folded
 * into either side, then New York, London, Tokyo, Sydney.
 *
 * The hours are the cash sessions as traders quote them, not exchange
 * opening times, because that is what "the London session" means to someone
 * reading this table.
 */

/** A market, and the hours it keeps on its own clock. */
const MARKETS = [
  { id: 'sydney', zone: 'Australia/Sydney', from: 7, to: 16 },
  { id: 'tokyo', zone: 'Asia/Tokyo', from: 9, to: 18 },
  { id: 'london', zone: 'Europe/London', from: 8, to: 17 },
  { id: 'newYork', zone: 'America/New_York', from: 8, to: 17 },
] as const;

type MarketId = (typeof MARKETS)[number]['id'];

export type SessionId = 'sydney' | 'tokyo' | 'london' | 'overlap' | 'newYork' | 'offHours';

export interface Session {
  id: SessionId;
  label: string;
  /** What the boundary actually is, for the reader to check against. */
  hours: string;
}

export const SESSIONS: readonly Session[] = [
  { id: 'sydney', label: 'Sydney', hours: '07:00–16:00 Sydney' },
  { id: 'tokyo', label: 'Tokyo', hours: '09:00–18:00 Tokyo' },
  { id: 'london', label: 'London', hours: '08:00–17:00 London' },
  { id: 'overlap', label: 'London–NY overlap', hours: 'both open' },
  { id: 'newYork', label: 'New York', hours: '08:00–17:00 New York' },
  { id: 'offHours', label: 'Off-hours', hours: 'every market shut' },
];

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

/**
 * The hour of day in a city, as a fraction.
 *
 * `hourCycle: 'h23'` rather than `hour12: false`: the latter is specified to
 * produce "24" for midnight in some implementations, which would read as an
 * hour past the end of every session instead of the start of the day.
 */
function clockIn(seconds: number, zone: string): { hour: number; weekday: string } | null {
  if (!Number.isFinite(seconds)) return null;
  let fmt = FORMATTERS.get(zone);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    FORMATTERS.set(zone, fmt);
  }
  const parts = fmt.formatToParts(new Date(seconds * 1000));
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? NaN);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? NaN);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return { hour: (h % 24) + m / 60, weekday };
}

/** Saturday and Sunday on the market's OWN calendar, not on UTC's. */
const WEEKEND = new Set(['Sat', 'Sun']);

/**
 * Whether a moment falls inside one market's hours.
 *
 * The weekday matters as much as the hour. Without it a Saturday noon reads
 * as the London session, because 12:00 is inside 08:00-17:00 — the hour is
 * right and the market is shut. Forex has no weekend, so every session has
 * to answer for the day as well as the time, and it answers on its own
 * calendar: Monday 07:00 in Sydney is Sunday evening in UTC and is the open
 * of the trading week, not the weekend.
 */
export function isOpen(seconds: number, market: MarketId): boolean {
  const m = MARKETS.find((x) => x.id === market);
  if (m === undefined) return false;
  const at = clockIn(seconds, m.zone);
  if (at === null || WEEKEND.has(at.weekday)) return false;
  // No session here wraps midnight on its own clock, so a plain range holds.
  return at.hour >= m.from && at.hour < m.to;
}

/**
 * The one session a moment belongs to.
 *
 * Order is the precedence described above and is the whole of the rule: the
 * first match wins, so a bar inside both London and New York is the overlap
 * and nothing else.
 */
export function sessionAt(seconds: number): SessionId {
  if (!Number.isFinite(seconds)) return 'offHours';
  const london = isOpen(seconds, 'london');
  const newYork = isOpen(seconds, 'newYork');
  if (london && newYork) return 'overlap';
  if (newYork) return 'newYork';
  if (london) return 'london';
  if (isOpen(seconds, 'tokyo')) return 'tokyo';
  if (isOpen(seconds, 'sydney')) return 'sydney';
  return 'offHours';
}

export const sessionLabel = (id: SessionId): string =>
  SESSIONS.find((s) => s.id === id)?.label ?? id;

/** What one trade contributes. Only the fields this file reads. */
export interface SessionTrade {
  bar_time: number;
  result_pips: number | null;
}

export interface SessionTotals {
  id: SessionId;
  label: string;
  hours: string;
  /** Signals that fired in the session, resolved or not. */
  fired: number;
  /** Of those, the ones with a result. */
  closed: number;
  wins: number;
  losses: number;
  /** Neither: closed within a pip and a half of entry. */
  scratches: number;
  /**
   * Pips, summed across pairs. A USD/JPY pip is 0.01 of a yen and a EUR/USD
   * pip is 0.0001 of a dollar, so this is a count on the assumption of one
   * lot size everywhere — the usual way a pip count is read, and not a
   * currency amount.
   */
  pips: number;
  /** Mean pips per closed trade. The figure that compares sessions. */
  average: number | null;
}

/** A scratch: inside a pip and a half of entry, either way. */
const SCRATCH = 1.5;

/**
 * Totals per session, in the fixed order above so the table does not
 * reorder itself as the record changes. Sessions with no trades are kept:
 * "nothing ever fired in Sydney" is an answer, and dropping the row makes
 * it look like the session does not exist.
 */
export function summariseSessions(trades: readonly SessionTrade[]): SessionTotals[] {
  const seen = new Map<SessionId, SessionTotals>();
  for (const s of SESSIONS) {
    seen.set(s.id, {
      id: s.id,
      label: s.label,
      hours: s.hours,
      fired: 0,
      closed: 0,
      wins: 0,
      losses: 0,
      scratches: 0,
      pips: 0,
      average: null,
    });
  }

  for (const t of trades) {
    const row = seen.get(sessionAt(t.bar_time));
    if (row === undefined) continue;
    row.fired += 1;
    const p = t.result_pips;
    if (p === null || !Number.isFinite(p)) continue;
    row.closed += 1;
    row.pips += p;
    if (p > SCRATCH) row.wins += 1;
    else if (p < -SCRATCH) row.losses += 1;
    else row.scratches += 1;
  }

  for (const row of seen.values()) {
    row.average = row.closed > 0 ? row.pips / row.closed : null;
  }
  return [...seen.values()];
}
