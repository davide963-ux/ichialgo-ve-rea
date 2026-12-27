/**
 * The cTrader bot is a second copy of the strategy, so its settings must not
 * drift from the first. ctrader/test/compare.mjs compares the behaviour; it
 * needs .NET, which the build machine does not have. This part does not.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ICHIMOKU } from './strategy.bundle.mjs';
import { QUIET_FROM, QUIET_TO } from './settings.mjs';

const source = readFileSync(new URL('../ctrader/IchialgoBacktest.cs', import.meta.url), 'utf8');
const parameter = (property) =>
  new RegExp(`DefaultValue = ([\\w.]+)[^\\n]*\\n\\s*public \\w+ ${property} \\{`).exec(source)?.[1];
const constant = (name) => Number(new RegExp(`\\b${name} = ([\\d.]+)`).exec(source)?.[1]);

describe('the cTrader bot', () => {
  it('starts from the website settings', () => {
    expect(parameter('UseBreakout')).toBe(String(ICHIMOKU.entries.breakout));
    expect(parameter('UsePullback')).toBe(String(ICHIMOKU.entries.pullback));
    expect(Number(parameter('MinStopPips'))).toBe(ICHIMOKU.minStopPips);
    expect(Number(parameter('BreakEvenAtPips'))).toBe(ICHIMOKU.breakEvenAtPips);
    expect(Number(parameter('BreakEvenLockPips'))).toBe(ICHIMOKU.breakEvenLockPips);
    expect(Number(parameter('CooldownMinutes'))).toBe(ICHIMOKU.cooldownMinutesAfterStop);
    expect(constant('TwistWithinBars')).toBe(ICHIMOKU.twistWithinBars);
    expect(constant('ConfirmWithinBars')).toBe(ICHIMOKU.confirmWithinBars);
    expect(constant('StopBuffer')).toBe(ICHIMOKU.stopBuffer);
    expect(constant('RangePeriod')).toBe(ICHIMOKU.rangePeriod);
    expect(source).toContain(`hour >= ${QUIET_FROM} && hour < ${QUIET_TO}`);
  });

  it('ports only what is switched on, so switching anything else on has to fail here', () => {
    expect(ICHIMOKU).toMatchObject({
      targetMultiples: [1, 2, 3],
      chikouFiltersPullback: true,
      pullbackNeedsCloudColour: false,
      maxDipBeyondLine: null,
      twistMustCross: false,
      pullbackSameBar: true,
      kumoRetest: false,
    });
  });

  it('refuses to trade a live account', () => {
    expect(source).toMatch(/RunningMode == RunningMode\.RealTime\)\s*\{[^}]*Stop\(\);\s*return;/);
  });
});
