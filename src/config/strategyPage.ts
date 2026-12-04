/**
 * The words on /strategy: how the system trades, in plain language.
 *
 * Every number is READ from the live config rather than typed, so the page
 * cannot describe a rule the scanner no longer runs. Change the stop buffer
 * or the break-even trigger in config/ichimokuStrategy.ts and this text
 * changes with it on the next build.
 *
 * Two readers, as with the rest of config/seo.ts: the build pre-renders this
 * into dist/strategy.html for search engines, and pages/StrategyPage.tsx
 * renders the same data in the app.
 */
import { ICHIMOKU_DEFAULT } from '../lib/indicators/ichimoku';
import { ICHIMOKU } from './ichimokuStrategy';
import { PAIRS } from './pairs';
import { STRATEGY_CONFIG } from './strategy';

export interface Section {
  heading: string;
  paragraphs?: string[];
  bullets?: string[];
  links?: { href: string; label: string }[];
}

export interface Faq {
  q: string;
  a: string;
}

const ichi = ICHIMOKU_DEFAULT;
const cfg = ICHIMOKU;

const TIMEFRAME_WORDS: Record<string, string> = {
  '1M': '1-minute',
  '5M': '5-minute',
  '15M': '15-minute',
  '30M': '30-minute',
  '1H': '1-hour',
  '4H': '4-hour',
  '1D': 'daily',
};
export const timeframeWords = TIMEFRAME_WORDS[STRATEGY_CONFIG.scanTimeframe] ?? STRATEGY_CONFIG.scanTimeframe;

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const pairList = list(PAIRS.map((p) => p.symbol));
const targetWords = `${list(cfg.targetMultiples.map((m) => `${m}×`))} the risk`;
const FRACTION_WORDS: Record<number, string> = { 2: 'half', 3: 'a third', 4: 'a quarter' };
const n = cfg.targetFractions.length;
const share = FRACTION_WORDS[n] ?? `${Math.round(cfg.targetFractions[0]! * 100)}%`;
const equalSplit = cfg.targetFractions.every((f) => Math.abs(f - cfg.targetFractions[0]!) < 1e-9);
const bufferPct = Math.round(cfg.stopBuffer * 100);

export const STRATEGY_SECTIONS: Section[] = [
  {
    heading: 'The Ichimoku Cloud in one minute',
    paragraphs: [
      'Ichimoku Kinko Hyo, "one-look equilibrium chart", was published by the Japanese journalist Goichi Hosoda. It is built from five lines, each the midpoint of a price range rather than an average, and Ichialgo uses the standard settings:',
    ],
    bullets: [
      `Tenkan-sen (conversion line): the midpoint of the last ${ichi.tenkan} bars' high and low. Fast; it shows short-term momentum.`,
      `Kijun-sen (base line): the same over ${ichi.kijun} bars. Slower; it acts as dynamic support or resistance.`,
      `Senkou Span A: the average of Tenkan-sen and Kijun-sen, plotted ${ichi.displacement} bars ahead.`,
      `Senkou Span B: the midpoint of the last ${ichi.senkouB} bars, plotted ${ichi.displacement} bars ahead. The space between the two spans is the Kumo, the cloud.`,
      `Chikou Span (lagging line): today's close plotted ${ichi.displacement} bars back, to compare price now with price then.`,
    ],
  },
  {
    heading: 'How Ichialgo uses it',
    paragraphs: [
      `A scanner checks ${pairList} on the ${timeframeWords} chart every time a bar closes. It reads the cloud as the trend filter: price above the cloud is an uptrend, below it a downtrend, and inside it a range, where the system does not trade at all.`,
      'It takes two kinds of entry, one for a trend starting and one for a trend resuming, and every signal must also pass the Chikou Span check. Only one trade is open per pair at a time: while a trade is running, the pair stays quiet until the trade has closed.',
    ],
  },
  {
    heading: 'Entry 1: the Kumo breakout',
    paragraphs: ['For a trend that is starting, after price has been ranging in or below the cloud. For a long:'],
    bullets: [
      'A bar closes above the cloud, having closed inside or below it on the bar before. That arms the setup.',
      `Within the next ${cfg.twistWithinBars} bars, the cloud being drawn ${ichi.displacement} bars ahead turns bullish: Senkou Span A above Senkou Span B. Price must still be above the cloud when it does.`,
      `The Chikou Span is clear: the close is above the close of ${ichi.displacement} bars earlier.`,
      'A break through a thick cloud is the stronger signal. It is reported on every signal, but a thin-cloud break is still taken.',
    ],
  },
  {
    heading: 'Entry 2: the Tenkan/Kijun pullback',
    paragraphs: ['For a trend that is already running and pauses. For a long:'],
    bullets: [
      'Price is above the cloud and Tenkan-sen is above Kijun-sen.',
      'A bar dips to Tenkan-sen or Kijun-sen: its low touches or crosses one of the lines.',
      `A bar then closes above Kijun-sen as a bullish candle (close above open), within ${cfg.confirmWithinBars} bars of the dip.${cfg.pullbackSameBar ? ' It can be the dip bar itself: a candle that wicks down to the line and closes back above it is a complete setup.' : ''}`,
      `${cfg.chikouFiltersPullback ? 'The Chikou Span is clear, as for the breakout.' : 'The Chikou Span is reported but not required.'}`,
    ],
  },
  {
    heading: 'The stop loss sits beyond the structure the trade relies on',
    paragraphs: [
      'A stop belongs where the reason for the trade stops being true, so each entry puts it somewhere different:',
    ],
    bullets: [
      'Pullback: just beyond Kijun-sen. The trade is a bet that the base line holds.',
      'Breakout: just beyond the far edge of the cloud. The trade is a bet that price has left the cloud, so a stop inside it would be hit by the zone price just crossed.',
      `"Just beyond" is ${bufferPct}% of the last ${cfg.rangePeriod} bars' high-to-low range, so it scales with how much the market is moving. Kijun-sen is the midpoint of that same range, so this needs no other indicator.`,
      ...(cfg.minStopPips > 0
        ? [`A signal whose stop would be closer than ${cfg.minStopPips} pips is skipped: that is too tight to survive normal spread and noise.`]
        : []),
    ],
  },
  {
    heading: 'Take-profits, break-even and the pause after a loss',
    bullets: [
      `Three take-profits, at ${targetWords}${equalSplit ? `, each closing ${share} of the position` : ''}. A trade that runs and then turns has already banked part of its gain.`,
      ...(cfg.breakEvenAtPips > 0
        ? [
            `Once a trade is ${cfg.breakEvenAtPips} pips in profit, the stop moves to ${cfg.breakEvenLockPips > 0 ? `${cfg.breakEvenLockPips} pip${cfg.breakEvenLockPips === 1 ? '' : 's'} past the entry, so a scratched trade covers the spread` : 'the entry'}.`,
          ]
        : []),
      ...(cfg.cooldownMinutesAfterStop > 0
        ? [
            `After a stop loss, the pair takes no new signal for ${cfg.cooldownMinutesAfterStop} minutes. A trade that banked a target before being stopped, or ended at break-even, does not count as a loss.`,
          ]
        : []),
    ],
  },
  {
    heading: 'Shorts are the mirror image',
    paragraphs: [
      'Every rule above reverses for a short: price below a cloud that turns bearish, Tenkan-sen below Kijun-sen, a rally to the lines that closes back below Kijun-sen on a bearish candle, the Chikou Span below its earlier close, and the stop above the structure.',
    ],
  },
  {
    heading: 'Where the rules come from',
    paragraphs: [
      'The two entries and the Chikou filter follow OANDA\'s Ichimoku Cloud trading guide, which describes them as parts of one method that work together. HowToTrade\'s Ichimoku Cloud trading strategy reads the cloud the same way: price above a green cloud is an uptrend, below a red one a downtrend. The stop placement, the three targets and the break-even rule are Ichialgo\'s own risk management on top.',
    ],
    links: [
      {
        href: 'https://www.oanda.com/us-en/skills-and-insights/education/technical-analysis/indicators-and-oscillators/ichimoku-cloud-trading-guide-key-strategies/',
        label: 'OANDA: Ichimoku Cloud trading guide',
      },
      {
        href: 'https://howtotrade.com/wp-content/uploads/2023/12/Ichimoku-Cloud-Trading-Strategy-1.pdf',
        label: 'HowToTrade: Ichimoku Cloud trading strategy (PDF)',
      },
    ],
  },
  {
    heading: 'Risk',
    paragraphs: [
      'Ichialgo shows what a rule-based system does; it is not financial advice. Forex trading carries a high risk of loss, and losses can exceed deposits on leveraged accounts. The Ichimoku Cloud works best in trending markets and gives more false signals in tight, choppy ones. Every signal the system has fired, and how it ended, is on the signal history page, so you can judge it on its record.',
    ],
  },
];

export const STRATEGY_FAQ: Faq[] = [
  {
    q: 'What Ichimoku settings does Ichialgo use?',
    a: `The standard ${ichi.tenkan}, ${ichi.kijun}, ${ichi.senkouB}: Tenkan-sen over ${ichi.tenkan} bars, Kijun-sen over ${ichi.kijun}, Senkou Span B over ${ichi.senkouB}, with the cloud plotted ${ichi.displacement} bars ahead and the Chikou Span ${ichi.displacement} bars back.`,
  },
  {
    q: 'Which pairs and timeframe does it scan?',
    a: `${pairList}, on the ${timeframeWords} chart, checked every time a bar closes.`,
  },
  {
    q: 'Does it use any indicator other than Ichimoku?',
    a: 'No. Entries, stops and the volatility buffer all come from the Ichimoku lines and the price range they are built from. There is no moving average, RSI or ATR anywhere in the rules.',
  },
  {
    q: 'Why is there no trade when price is inside the cloud?',
    a: 'Inside the cloud the market has no clear trend, which is exactly where Ichimoku gives the most false signals. Both entries need price clear of the cloud.',
  },
  {
    q: 'Where can I see how the signals performed?',
    a: 'On the signal history page, which lists every signal with its entry, stop, take-profits and result in pips, pair by pair.',
  },
];

/** Every word on the page, for length checks and the static HTML. */
export function strategyWordCount(): number {
  const text = [
    ...STRATEGY_SECTIONS.flatMap((s) => [s.heading, ...(s.paragraphs ?? []), ...(s.bullets ?? [])]),
    ...STRATEGY_FAQ.flatMap((f) => [f.q, f.a]),
  ].join(' ');
  return text.split(/\s+/).filter(Boolean).length;
}
