/**
 * Cutting a trade by hand at a loss, before the stop.
 *
 * The mirror of the discretionary profit-take: the market turned and
 * waiting for the stop would hand back pips that are still there. The
 * dangerous part is what gets WRITTEN — a cut is a losing trade and has to
 * read as one, with its own smaller figure rather than the stop's.
 */
import { describe, expect, it } from 'vitest';
import { MANUAL_RESULTS, manualPips } from './admin.mjs';
import { formatResolution } from './notify.mjs';

describe('the outcomes a person may record', () => {
  it('offers a cut alongside the profit-take', () => {
    expect(MANUAL_RESULTS).toContain('loss');
    expect(MANUAL_RESULTS).toContain('profit');
  });
});

describe('what a cut is credited with', () => {
  const short = { symbol: 'EUR/USD', direction: 'SHORT', entry: 1.08475, stop: 1.08791, targets: [1.08159, 1.07843, 1.07527] };

  /** The typed price, not the stop: that is where the trade actually ended. */
  it('credits the price taken, not the stop', () => {
    const pips = manualPips({ ...short, exitPrice: 1.08718, result: 'loss' });
    expect(pips).toBeCloseTo(-24.3, 1);
  });

  it('is a smaller loss than the stop would have been', () => {
    const cut = manualPips({ ...short, exitPrice: 1.08718, result: 'loss' });
    const stopped = manualPips({ ...short, exitPrice: short.stop, result: 'sl' });
    expect(cut).toBeGreaterThan(stopped);
    expect(stopped).toBeCloseTo(-31.6, 1);
  });

  it('works the same way on a long', () => {
    const pips = manualPips({
      symbol: 'USD/CHF', direction: 'LONG', entry: 0.85574, stop: 0.85415,
      targets: [0.85733], exitPrice: 0.85500, result: 'loss',
    });
    expect(pips).toBeCloseTo(-7.4, 1);
  });
});

describe('how a cut is announced', () => {
  const trade = { symbol: 'EUR/USD', direction: 'SHORT', entry: 1.08475, stop_loss: 1.08791, bar_time: 1796700000 };

  /**
   * The stop was published as a number. "STOP LOSS" beside a smaller pip
   * figure is a mismatch any reader can check in one glance, and the whole
   * value of these messages is that they can be trusted without checking.
   */
  it('does not call a cut a stop loss', () => {
    const text = formatResolution(trade, { result: 'sl', resultPips: -24.3, exitPrice: 1.08718, atOwnPrice: true });
    expect(text).toContain('CLOSED EARLY');
    expect(text).not.toContain('STOP LOSS');
    expect(text).toContain('cut before the stop');
    expect(text).toContain('24.3');
  });

  it('still calls a real stop a stop loss', () => {
    const text = formatResolution(trade, { result: 'sl', resultPips: -31.6, exitPrice: 1.08791 });
    expect(text).toContain('STOP LOSS');
    expect(text).not.toContain('CLOSED EARLY');
  });

  /** A profit-take must not be caught by the cut wording. */
  it('leaves the profit side alone', () => {
    const text = formatResolution(trade, { result: 'tp1', resultPips: 20, exitPrice: 1.0828, atOwnPrice: true });
    expect(text).toContain('closed in profit');
    expect(text).not.toContain('CLOSED EARLY');
  });
});
