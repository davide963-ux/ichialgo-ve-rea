import { describe, expect, it } from 'vitest';
import { delayedText, oldestDelayed } from './ConnectionBanner';

const MIN = 60_000;

describe('the delayed-prices notice', () => {
  it('is silent while every price is live', () => {
    expect(oldestDelayed([])).toBeNull();
    expect(oldestDelayed([{ timestamp: 1 }])).toBeNull();
  });

  it('reports the oldest delayed price', () => {
    expect(oldestDelayed([{ timestamp: 1 }, { timestamp: 9, delayed: true }, { timestamp: 5, delayed: true }])).toBe(5);
  });

  it('states the age, and does not promise updates at the weekend', () => {
    expect(delayedText(0, 30_000)).toContain('less than a minute ago');
    expect(delayedText(0, MIN)).toContain('1 minute ago');
    expect(delayedText(0, 4 * MIN)).toContain('4 minutes ago');
    expect(delayedText(0, 2000 * MIN)).toBe('Prices are from the last scan before the market closed.');
  });
});
