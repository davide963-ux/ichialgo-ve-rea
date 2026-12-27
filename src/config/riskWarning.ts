/**
 * The risk warning shown on every page.
 *
 * Required by IC Markets of its partners. One constant with two readers: the
 * footer in App.tsx, and scripts/prerender-seo.mjs, so it is in the page
 * before any script runs and for anyone checking without one.
 *
 * No "X% of retail accounts lose money" figure: that number belongs to a
 * specific broker entity and has to come from the broker.
 */
export const RISK_WARNING_TITLE = 'Risk warning';
export const RISK_WARNING =
  'CFDs and leveraged forex are complex products and carry a high risk of losing money rapidly due to leverage. ' +
  'You can lose all of the money you deposit and, in some cases, more. They are not suitable for everyone. ' +
  'Only trade with money you can afford to lose, make sure you understand how CFDs work, and seek independent advice if you need it. ' +
  'The signals, statistics and results on this website are for information only and are not investment advice. ' +
  'Past performance does not guarantee future results.';
