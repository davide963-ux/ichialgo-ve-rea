/**
 * The strategy. One system, from OANDA's Ichimoku Cloud trading guide.
 *
 * WHY ONE AND NOT THREE
 * ─────────────────────
 * Their article does not present a menu. It says:
 *
 *   "The Ichimoku Cloud supports four core trading approaches: the Kumo
 *    breakout, the Tenkan-Kijun trend-continuation pullback, the Chikou span
 *    confirmation filter, and future support and resistance zones
 *    identification. THESE STRATEGIES WORK TOGETHER to help traders identify
 *    breakouts, trend resumption setups, and signal validation."
 *
 * So they are parts of one system, not rivals:
 *
 *   two entries   a breakout catches a trend CHANGE after consolidation;
 *                 a pullback catches a trend CONTINUATION. One system needs
 *                 both, because a trend has to start before it can resume.
 *   one filter    Chikou, validating either of them.
 *   one geometry  the Kumo and Kijun as support and resistance — which is
 *                 where the stop goes.
 *
 * An earlier version of this file had them as three selectable strategies
 * competing in a backtest. Each rule was faithful and the arrangement was
 * not: it measured the parts against each other instead of running the
 * system the article describes.
 *
 * Nothing here refers to a moving average or an average true range, and
 * nothing in the detector that reads it does either — a test reads every
 * strategy file and fails if one appears.
 */

/**
 * Which entries may open a trade.
 *
 * One strategy, two entries, and they do not have to be measured together:
 * on the first 59 closed trades the breakout made +8.8R while the pullback
 * lost 7.8R, which a combined figure of +1R says nothing about. These let
 * either be switched off from the admin page and the result watched.
 *
 * The switch is honoured INSIDE the detector rather than by filtering what
 * it returns, and that distinction matters. The detector replays a position
 * per pair: an entry that is "off" but still allowed to arm would block the
 * other one from firing, and the experiment would measure something nobody
 * asked for.
 */
export interface EnabledEntries {
  breakout: boolean;
  pullback: boolean;
}

export interface IchimokuConfig {
  /** Which entries may open a trade. Both, unless told otherwise. */
  entries: EnabledEntries;

  // ── entry A: the Kumo breakout ─────────────────────────────────────────
  /**
   * How long a cloud break stays live waiting for the span twist, in bars.
   *
   * OURS. The article gives no limit, but it does require both:
   *
   *   "Price breaks above the cloud. Cloud is turning bullish (Span A
   *    crossing above span B)"
   *
   * and in both of its worked examples the twist arrived AFTER the break —
   * three hours later on AUD/USD, twenty-six on NZD/USD. Demanding both on
   * one bar would reject the article's own illustrations, so the break arms
   * the setup and the twist completes it. 52 bars leaves room for their worst
   * example without letting a break pair with a twist weeks later.
   */
  twistWithinBars: number;

  // ── entry B: the Tenkan/Kijun pullback ─────────────────────────────────
  /**
   * How long a pullback stays live waiting for its confirming close, in bars.
   *
   * OURS. Their rules are:
   *
   *   "Pullback touches or dips slightly below Tenkan-sen or Kijun-sen."
   *   "Price closes above Kijun-sen with a bullish candlestick."
   *
   * Two events on two bars — their USD/JPY example has the dip in the morning
   * and the confirming 1pm close — with no stated limit between them. 26 bars
   * is one Kijun period, the same window the line being traded is built from.
   * The setup also expires early when its own conditions break.
   */
  confirmWithinBars: number;

  // ── the filter ─────────────────────────────────────────────────────────
  /**
   * Require Chikou on the pullback as well as the breakout.
   *
   * The article attaches the filter explicitly to the breakout — "it can be
   * used in conjunction with the Kumo (Cloud) breakout strategy" — while
   * describing the four approaches as working together. Applying it to both
   * is the "work together" reading, and it is a flag rather than a hard rule
   * so the literal reading can be measured against it.
   */
  chikouFiltersPullback: boolean;

  // ── rule-fidelity switches (see README "Audit against the sources") ────
  /**
   * Pullback requires the cloud IN EFFECT to be the trade's colour.
   *
   * OANDA: "Price above the Cloud (GREEN COLOURED)" / "Price below the Cloud
   * (RED COLOURED)". HowToTrade: "a bullish trend is typically indicated when
   * the price is above a green cloud". Without it a long can be taken above
   * a red cloud — the trend has not yet confirmed.
   */
  pullbackNeedsCloudColour: boolean;
  /**
   * How far past Tenkan/Kijun the pullback may reach and still count, as a
   * fraction of the 26-bar range. Null = unlimited (the old behaviour).
   *
   * OANDA: "touches or dips SLIGHTLY below". A bar that plunges far through
   * the base line is a failed line, not a touch.
   */
  maxDipBeyondLine: number | null;
  /**
   * Breakout requires the leading cloud to actually CROSS to the trade's
   * colour after the break, rather than already being that colour.
   *
   * OANDA: "Cloud is TURNING bullish (Span A CROSSING above span B)".
   * HowToTrade: "the cloud turns from red to green".
   */
  twistMustCross: boolean;
  /**
   * Let one bar be both the touch and the confirming close (a candle that
   * dips to Kijun and closes back above it, bullish). The article's rules
   * allow it; the two-bar state machine did not.
   */
  pullbackSameBar: boolean;

  // ── entry C: the Kumo retest (HowToTrade) ──────────────────────────────
  /**
   * Turn on the third entry: price clear of the cloud comes back to it,
   * holds its far edge, and closes back out on the trade's candle.
   *
   * HowToTrade, "Ichimoku Cloud Break – Pullback Strategy": "wait for the
   * price to pull back to the green Ichimoku Cloud" … "Once the price tests
   * the Ichimoku cloud channel and fails to break it, you can safely enter a
   * position with a tight stop-loss". And in its key-levels example: "when
   * the price hits the Ichimoku cloud and bounces back upwards, we have a
   * clear signal to enter".
   *
   * Without it, a dip that closes inside the cloud simply cancels the
   * pullback setup, so this trade could never be taken.
   */
  kumoRetest: boolean;
  /**
   * How long a retest waits for its close back out of the cloud, in bars.
   * OURS: the source gives no limit; 26 is one Kijun period, like the
   * pullback's window.
   */
  retestWithinBars: number;
  /** Require Chikou clear of its prior 26-period close on the retest too. */
  chikouFiltersRetest: boolean;

  // ── the exit ───────────────────────────────────────────────────────────
  /**
   * How far beyond the structure the stop sits, as a fraction of the 26-bar
   * range.
   *
   * The LEVEL is the article's; the buffer is ours. A stop exactly on the
   * line gets taken out by the wick that retests it, and the buffer has to
   * scale with the market, so it is expressed in the only Ichimoku-native
   * measure of distance there is — the 26-bar high-low range, which is the
   * Kijun's own width.
   */
  stopBuffer: number;
  /**
   * Take profit = this many times the stop distance.
   *
   * OURS, entirely. The article gives no target anywhere, and no position
   * sizing either. It is the one part of the ticket with nothing behind it.
   */
  rewardMultiple: number;
  /**
   * Where the three take-profits sit, as multiples of the risk, nearest
   * first — and what share of the position each one closes.
   *
   * OURS ENTIRELY. The article names no target at all, so both the levels
   * and the split are a choice; 1R/2R/3R in equal thirds is the ordinary
   * scale-out and alternatives are swept in the README rather than argued
   * about. `rewardMultiple` above is the FURTHEST of them, kept as its own
   * field because it is what sizes the ticket and what the risk/reward on
   * the plan card refers to.
   *
   * The point of three rather than one is what happens to a trend entry
   * that goes your way and comes back: with a single target that is a full
   * loss, and with three the first one has already banked a third of the
   * position. It is also why the result model has to record how FAR a trade
   * got rather than just whether it won.
   */
  targetMultiples: readonly number[];
  /** Share of the position closed at each target. Same length; sums to 1. */
  targetFractions: readonly number[];
  /**
   * The lookback whose high-low range sizes the buffer. Ichimoku's own 26 —
   * Kijun-sen is this range's midpoint, so it is not a new indicator.
   */
  rangePeriod: number;
  /**
   * Move the stop to break-even once the trade is this many pips in profit.
   * 0 disables it.
   *
   * OURS ENTIRELY, like the target, and the one rule in the ticket that is
   * not a distance Ichimoku supplies. Worth knowing what a FIXED pip trigger
   * means in practice: against the average 41-pip stop it arms at about a
   * quarter of the risk, but the breakout worked example risks 7.2 pips, so
   * there 10 pips is past 1.3R and arms only just short of the target. A
   * trigger expressed as a fraction of the risk would behave the same way on
   * every trade; both are measured in the README. This is the one that runs.
   */
  breakEvenAtPips: number;
  /**
   * How far into profit the stop is moved when that trigger is reached, in
   * pips. 0 moves it to the entry exactly.
   *
   * 1 pip rather than 0 so the scratch is break-even AFTER COSTS instead of
   * before them. A stop sitting on the entry gives back the spread every
   * time it is hit, and on a rule that scratches most of its trades that is
   * the difference between a small loss and nothing at all.
   *
   * It is not free: for a long the stop now sits ABOVE the entry, so it is
   * reached slightly sooner and catches trades that a stop at the entry
   * would have survived.
   */
  breakEvenLockPips: number;
  /**
   * Bars opening before this UNIX second feed the indicators but never open
   * a trade. Null means no cutoff, which is the default and what the
   * backtest uses.
   *
   * NOT A STRATEGY RULE — an operational one. It exists so a restarted
   * history actually starts where it says it does. Without it, a detector
   * handed 300 bars re-derives the whole window: a trade it would have
   * opened on Friday is still "running" on Monday and holds the pair, so
   * the first day of a clean history inherits a position nobody took.
   *
   * It has to reach the DETECTOR rather than just filter what gets written,
   * for exactly that reason. Filtering the output would leave the phantom
   * position in place and simply hide it.
   */
  tradeFrom: number | null;
  /**
   * Refuse a signal whose stop sits closer than this many pips.
   *
   * A 4-pip stop is not a tighter version of a 25-pip one, it is a
   * different bet: measured over the fixtures, trades with a stop under 10
   * pips are stopped out about 40% of the time against about 20% for the
   * 25-40 band, and once a 1-pip spread is charged the tightest band's
   * interval spans zero while every wider band stays positive. A quarter of
   * the risk going to the spread before the trade starts is the structural
   * reason; the stop-out rate is what you notice.
   *
   * The stop is a fraction of the 26-bar range, so a tiny one means the
   * range itself has collapsed — the market is not moving enough for this
   * system to have an opinion worth acting on.
   *
   * 0 switches it off.
   */
  minStopPips: number;
  /**
   * After a stop-out, refuse new signals on that pair for this many minutes.
   *
   * Three entries in a row on one pair, each stopped, is the same wrong read
   * being taken three times: the conditions that produced the first signal
   * are still there when the second fires. A pause does not improve the
   * read, it limits what one of them costs.
   *
   * Only a genuine stop starts it. A trade that banked a target and then
   * had its remainder stopped is a winner, and a break-even scratch is not
   * a loss, so neither pauses the pair.
   *
   * Counted in minutes of BAR TIME, so it means the same hour whatever
   * timeframe the system is run on. 0 switches it off.
   */
  cooldownMinutesAfterStop: number;
}

export const ICHIMOKU: IchimokuConfig = {
  entries: { breakout: true, pullback: true },
  twistWithinBars: 52,
  confirmWithinBars: 26,
  chikouFiltersPullback: true,
  pullbackNeedsCloudColour: false,
  maxDipBeyondLine: null,
  twistMustCross: false,
  pullbackSameBar: true,
  kumoRetest: false,
  retestWithinBars: 26,
  chikouFiltersRetest: true,
  stopBuffer: 0.1,
  rewardMultiple: 3,
  targetMultiples: [1, 2, 3],
  targetFractions: [1 / 3, 1 / 3, 1 / 3],
  rangePeriod: 26,
  breakEvenAtPips: 10,
  breakEvenLockPips: 1,
  tradeFrom: null,
  minStopPips: 10,
  cooldownMinutesAfterStop: 60,
};

/**
 * WHERE THE STOP GOES, AND WHY THE ARTICLE DOES DECIDE IT
 * ──────────────────────────────────────────────────────
 * I said earlier that OANDA specifies no stop. That was too quick. They do
 * not give a stop RULE, but they name the support and resistance twice, and
 * the system has only one place a stop can honestly go — beyond whatever the
 * entry was relying on:
 *
 *   Kijun-sen   "Purpose: Stronger trend confirmation and acts as dynamic
 *                support/resistance."
 *   The Kumo    "...act as a potential future support zone if price is above
 *                the Cloud, and as a potential future resistance zone if
 *                price is below the Cloud."
 *
 * So each entry's stop sits beyond its own structure:
 *
 *   pullback  -> beyond KIJUN. The trade is a bet that the base line holds;
 *                if it does not, the reason for the trade is gone.
 *   breakout  -> beyond the FAR CLOUD EDGE. The trade is a bet that price
 *                has left the zone; a stop inside the cloud would be stopped
 *                out by the zone it just crossed.
 *
 * That makes the stop a consequence of the rule rather than a number bolted
 * on, and it is why the breakout's stop is wider: a thick cloud is the
 * article's own measure of a more significant break, and it needs the room.
 */
export type EntryType = 'breakout' | 'pullback' | 'retest';
