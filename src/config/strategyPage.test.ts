/**
 * /strategy describes the rules the scanner runs. These tests tie the words
 * to the config, so a setting cannot change without the page changing too —
 * and a page that drifted from the code would be telling readers about a
 * system that does not exist.
 */
import { describe, expect, it } from 'vitest';
import { ICHIMOKU_DEFAULT } from '../lib/indicators/ichimoku';
import { ICHIMOKU } from './ichimokuStrategy';
import { PAIRS } from './pairs';
import { STRATEGY, strategyJsonLd } from './seo';
import { STRATEGY_FAQ, STRATEGY_SECTIONS, strategyWordCount, timeframeWords } from './strategyPage';

const text = [
  ...STRATEGY_SECTIONS.flatMap((s) => [s.heading, ...(s.paragraphs ?? []), ...(s.bullets ?? [])]),
  ...STRATEGY_FAQ.flatMap((f) => [f.q, f.a]),
].join('\n');

describe('/strategy text', () => {
  it('is long enough to be worth ranking', () => {
    expect(strategyWordCount()).toBeGreaterThan(700);
  });

  it('names every pair the scanner trades, and its timeframe in words', () => {
    for (const p of PAIRS) expect(text).toContain(p.symbol);
    expect(timeframeWords).toBe('30-minute');
    expect(text).toContain('30-minute chart');
  });

  it('states the Ichimoku periods the indicator actually uses', () => {
    const { tenkan, kijun, senkouB, displacement } = ICHIMOKU_DEFAULT;
    expect(text).toContain(`last ${tenkan} bars`);
    expect(text).toContain(`same over ${kijun} bars`);
    expect(text).toContain(`last ${senkouB} bars`);
    expect(text).toContain(`${displacement} bars ahead`);
  });

  it('states the live entry windows, stop and exit rules', () => {
    expect(text).toContain(`Within the next ${ICHIMOKU.twistWithinBars} bars`);
    expect(text).toContain(`within ${ICHIMOKU.confirmWithinBars} bars of the dip`);
    expect(text).toContain(`${Math.round(ICHIMOKU.stopBuffer * 100)}% of the last ${ICHIMOKU.rangePeriod} bars`);
    expect(text).toContain(`closer than ${ICHIMOKU.minStopPips} pips`);
    expect(text).toContain(`${ICHIMOKU.breakEvenAtPips} pips in profit`);
    expect(text).toContain(`for ${ICHIMOKU.cooldownMinutesAfterStop} minutes`);
    expect(text).toContain(`at ${ICHIMOKU.targetMultiples.map((m) => `${m}×`).join(', ').replace(/, (?=[^,]*$)/, ' and ')} the risk, each closing a third of the position`);
  });

  it('describes same-bar pullbacks exactly when the live config allows them', () => {
    expect(text.includes('It can be the dip bar itself')).toBe(ICHIMOKU.pullbackSameBar);
  });

  it('does not describe the Kumo retest, which is off in live', () => {
    expect(ICHIMOKU.kumoRetest).toBe(false);
    expect(text.toLowerCase()).not.toContain('retest');
  });

  it('gives search engines an FAQ that matches the questions on the page', () => {
    const ld = strategyJsonLd() as { '@graph': [{ '@type': string }, { '@type': string; mainEntity: { name: string }[] }] };
    expect(ld['@graph'][0]['@type']).toBe('Article');
    expect(ld['@graph'][1].mainEntity.map((q) => q.name)).toEqual(STRATEGY_FAQ.map((f) => f.q));
    expect(STRATEGY.faq).toBe(STRATEGY_FAQ);
  });
});
