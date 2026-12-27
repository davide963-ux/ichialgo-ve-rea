/**
 * What each page is called, and what it says before JavaScript runs.
 *
 * ONE SOURCE FOR TWO READERS
 * ──────────────────────────
 * The app is a single-page React app, so without help every URL serves the
 * same empty `<div id="root">` with the same title. A crawler that does not
 * run JavaScript — and the link-preview bots of every chat app — sees no
 * text at all, and one that does sees seven pages with one title.
 *
 * Two things read this file, so the words cannot drift apart:
 *
 *   scripts/prerender-seo.mjs   at BUILD time writes dist/<route>/index.html
 *                               with this title, description, canonical URL,
 *                               social tags and a static summary in #root
 *   useSeo() in each page       at RUN time keeps the same tags right as the
 *                               visitor moves between pages without a reload
 *
 * The static summary is visible, true, and replaced by the live page the
 * moment React mounts (createRoot replaces #root's children). It is a short
 * description of the page, not a separate text written for robots.
 */
import { PAIRS, pairToSlug } from './pairs';
export { RISK_WARNING, RISK_WARNING_TITLE } from './riskWarning';
import { STRATEGY_FAQ, STRATEGY_SECTIONS, type Faq, type Section } from './strategyPage';

export const SITE_URL = 'https://www.ichialgo.world';
export const SITE_NAME = 'Ichialgo';
/** 1200 × 630, the size every link preview crops to. */
export const OG_IMAGE = `${SITE_URL}/og-image.png`;

export interface PageSeo {
  /** Path, starting with '/'. Null for pages that have no single URL (404). */
  path: string | null;
  title: string;
  description: string;
  /** False keeps the page out of search results (it is still crawlable). */
  index: boolean;
  /** Shown in #root before JavaScript runs. */
  h1: string;
  paragraphs: string[];
  /** Long-form pages only: the body, rendered in full in the static HTML. */
  sections?: Section[];
  faq?: Faq[];
}

const pairName = (symbol: string) => symbol.replace('/', ' / ');

export const HOME: PageSeo = {
  path: '/',
  title: 'Ichialgo | Ichimoku Cloud Forex signals, live',
  description:
    'Live Forex scanner running a pure Ichimoku Cloud system on the majors: Kumo breakouts and Tenkan/Kijun pullbacks with entry, stop loss and three take-profits.',
  index: true,
  h1: 'Ichimoku Cloud Forex signals, live',
  paragraphs: [
    'Ichialgo scans the major Forex pairs and runs one Ichimoku Cloud system on every closed bar. It takes two entries: a Kumo breakout, when price leaves the cloud and the cloud ahead turns with it, and a Tenkan/Kijun pullback, when a trend clear of the cloud dips to its lines and closes back through Kijun-sen.',
    'Every signal comes with its entry, a structural stop loss beyond Kijun-sen or the far cloud edge, three take-profits at one, two and three times the risk, and a break-even rule. Chikou Span confirms each one.',
  ],
};

export const STRATEGY: PageSeo = {
  path: '/strategy',
  title: 'Ichimoku Cloud trading strategy, rule by rule | Ichialgo',
  description:
    'The exact Ichimoku Cloud rules Ichialgo trades: Kumo breakout and Tenkan/Kijun pullback entries, Chikou confirmation, stop loss placement and take-profits.',
  index: true,
  h1: 'The Ichimoku Cloud strategy, rule by rule',
  paragraphs: [
    'Every rule the Ichialgo scanner trades, in plain language: what the Ichimoku lines are, the two entries, where the stop loss goes and how a trade is managed to its exit.',
  ],
  sections: STRATEGY_SECTIONS,
  faq: STRATEGY_FAQ,
};

export const HISTORY: PageSeo = {
  path: '/history',
  title: 'Signal history and results | Ichialgo',
  description:
    'Every Ichimoku signal the scanner has fired, with how each trade ended: take-profits banked, break-even or stop loss, in pips, pair by pair.',
  index: true,
  h1: 'Signal history',
  paragraphs: [
    'A server-side scanner records every signal the Ichimoku system fires, so this history is a log of what the market did rather than of when someone had the site open. Each row shows the pair, the direction, the entry type and how far the trade got.',
    'Results are totalled pair by pair, in pips, so the record can be checked against a chart by hand.',
  ],
};

export const EQUITY: PageSeo = {
  path: '/equity',
  title: 'Equity curve and max drawdown | Ichialgo',
  description:
    'Every closed Ichimoku signal as one running total in R, with maximum drawdown, expectancy per trade and profit factor. Counted by the fills and at full size.',
  index: true,
  h1: 'Equity curve',
  paragraphs: [
    'Every signal the scanner has closed, in the order it closed, as a single running total. Measured in R — the result of a trade divided by the risk it took — because a curve has to cross pairs and pips do not: a JPY pip and a EUR/USD pip are different amounts of money.',
    'Beneath the curve is the drawdown: how far the total sat below its own high-water mark at the time, measured from the running peak rather than from the all-time high. The page reports maximum drawdown, expectancy per trade, profit factor and the worst losing streak, and counts the record two ways — what a position taken in thirds actually kept, and how far the move went.',
  ],
};

export const CALCULATOR: PageSeo = {
  path: '/calculator',
  title: 'Forex position size calculator | Ichialgo',
  description:
    'Work out the lot size for a Forex trade from your USD account balance, the percentage you want to risk and the stop loss in pips, including JPY pairs.',
  index: true,
  h1: 'Position size calculator',
  paragraphs: [
    'Enter your account balance in US dollars, the share of it you are willing to risk and the distance to your stop loss, and the calculator gives the position size.',
    'It values each pip through the live exchange rate, so JPY pairs, where a pip is 0.01, are sized correctly as well as the majors.',
  ],
};

export const ADMIN: PageSeo = {
  path: '/admin',
  title: 'Admin | Ichialgo',
  description: 'Operator page.',
  index: false,
  h1: 'Admin',
  paragraphs: [],
};

export const NOT_FOUND: PageSeo = {
  path: null,
  title: 'Page not found | Ichialgo',
  description: 'This page does not exist.',
  index: false,
  h1: 'This page does not exist',
  paragraphs: [],
};

export function pairSeo(symbol: string): PageSeo {
  const name = pairName(symbol);
  const listed = PAIRS.some((p) => p.symbol === symbol);
  return {
    path: `/pair/${pairToSlug(symbol)}`,
    title: `${symbol} Ichimoku Cloud signals and live chart | Ichialgo`,
    description: `Live ${symbol} chart with the Ichimoku Cloud, Tenkan-sen and Kijun-sen, the current breakout or pullback setup, and every ${symbol} signal with its result.`,
    // A pair the scanner no longer trades keeps its page for its history,
    // but it is not something to send a searcher to.
    index: listed,
    h1: `${name} Ichimoku signals`,
    paragraphs: [
      `The ${symbol} page shows the live chart with the full Ichimoku Cloud, where price sits against the Kumo, Tenkan-sen and Kijun-sen, and whether a Kumo breakout or Tenkan/Kijun pullback setup is forming.`,
      `Below the chart is every ${symbol} signal the system has fired, with its entry, stop loss, take-profits and result.`,
    ],
  };
}

/** Every page that should be in the sitemap and pre-rendered as its own file. */
export function indexablePages(): PageSeo[] {
  return [HOME, STRATEGY, ...PAIRS.map((p) => pairSeo(p.symbol)), HISTORY, EQUITY, CALCULATOR];
}

export const absoluteUrl = (path: string) => `${SITE_URL}${path === '/' ? '/' : path}`;

/** Structured data for the home page: what the site is, for search engines. */
export function homeJsonLd(): object {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        url: `${SITE_URL}/`,
        name: SITE_NAME,
        description: HOME.description,
        inLanguage: 'en',
      },
      {
        '@type': 'WebApplication',
        name: SITE_NAME,
        url: `${SITE_URL}/`,
        applicationCategory: 'FinanceApplication',
        operatingSystem: 'Any (web browser)',
        description: HOME.description,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      },
    ],
  };
}

/** Structured data for /strategy: an article, and its questions as an FAQ. */
export function strategyJsonLd(): object {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Article',
        headline: STRATEGY.h1,
        description: STRATEGY.description,
        url: absoluteUrl('/strategy'),
        image: OG_IMAGE,
        inLanguage: 'en',
        publisher: { '@type': 'Organization', name: SITE_NAME, url: `${SITE_URL}/` },
      },
      {
        '@type': 'FAQPage',
        mainEntity: STRATEGY_FAQ.map((f) => ({
          '@type': 'Question',
          name: f.q,
          acceptedAnswer: { '@type': 'Answer', text: f.a },
        })),
      },
    ],
  };
}
