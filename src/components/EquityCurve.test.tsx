/**
 * The equity chart's geometry.
 *
 * A chart is the one component where a silent arithmetic slip is invisible:
 * a wrong y maps to a plausible-looking line. So the assertions here are on
 * the path data itself — that zero is where the scale says it is, that the
 * curve's own extremes land on the panel's edges, and that the drawdown band
 * sits on its floor whenever equity is at a high.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { EquityCurve } from './EquityCurve';
import { buildCurve, maxDrawdownOf } from '../lib/equity';
import type { StoredSignal } from '../hooks/useSignalHistory';

const DAY = 86_400;

function trade(id: string, at: number, kind: 'win' | 'loss'): StoredSignal {
  const base = {
    id,
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: at,
    detected_at: at,
    source: 'candle' as const,
    direction: 'LONG' as const,
    entry: 1.0,
    stop_loss: 0.99,
    stop_pips: 100,
    targets: [1.01, 1.02, 1.03],
    exit_at: at,
    entry_type: 'breakout',
    kumo: null, kijun: null, tenkan: null, senkou_a: null, senkou_b: null,
    senkou_ahead_a: null, senkou_ahead_b: null, distance_pips: null,
    range_pips: null, cloud_pips: null, score: null, checks_total: null,
    checks: null, take_profit: null, break_even: null, target_times: null,
    banked_pips: null, bars_held: null,
  };
  return (
    kind === 'win'
      ? { ...base, result: 'tp3', targets_hit: 3, exit_price: 1.03, result_pips: 300 }
      : { ...base, result: 'sl', targets_hit: 0, exit_price: 0.99, result_pips: -100 }
  ) as StoredSignal;
}

/** Pull the `d` of one path class out of the rendered markup. */
const pathOf = (html: string, cls: string) => {
  const m = html.match(new RegExp(`<path d="([^"]+)" class="${cls}"`));
  return m?.[1] ?? null;
};

/** Every "L x y" vertex of a path, as numbers. */
const vertices = (d: string) =>
  [...d.matchAll(/[ML] ([\d.]+) ([\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));

const draw = (signals: StoredSignal[]) => {
  const curve = buildCurve(signals, 'fills');
  return renderToStaticMarkup(
    <EquityCurve curve={curve} maxDrawdown={maxDrawdownOf(curve)} unitNote="test" />,
  );
};

describe('EquityCurve', () => {
  it('says there is nothing to draw rather than rendering an empty frame', () => {
    const html = draw([]);
    expect(html).toContain('No closed trades yet');
    expect(html).not.toContain('<svg');
  });

  it('draws one vertex per trade, plus the zero the curve starts from', () => {
    const html = draw([trade('a', DAY, 'win'), trade('b', 2 * DAY, 'loss'), trade('c', 3 * DAY, 'win')]);
    const d = pathOf(html, 'eq-line');
    expect(d).not.toBeNull();
    expect(vertices(d!)).toHaveLength(4);
  });

  it('puts the first and last trade on the left and right edges of the plot', () => {
    const html = draw([trade('a', DAY, 'win'), trade('b', 10 * DAY, 'loss')]);
    const v = vertices(pathOf(html, 'eq-line')!);
    // PAD.left = 44, and the plot ends at 760 − PAD.right(58) = 702.
    expect(v[0]!.x).toBeCloseTo(44, 1);
    expect(v[v.length - 1]!.x).toBeCloseTo(702, 1);
  });

  it('rises on a winner and falls on a loser — y decreases as equity grows', () => {
    const v = vertices(pathOf(draw([trade('a', DAY, 'win'), trade('b', 2 * DAY, 'loss')])!, 'eq-line')!);
    // v[0] is the zero start, v[1] the +2R win, v[2] the −1R loss.
    expect(v[1]!.y).toBeLessThan(v[0]!.y);
    expect(v[2]!.y).toBeGreaterThan(v[1]!.y);
  });

  it('holds the drawdown band on its own floor while equity keeps making highs', () => {
    const html = draw([trade('a', DAY, 'win'), trade('b', 2 * DAY, 'win')]);
    const v = vertices(pathOf(html, 'dd-fill')!);
    // Every vertex of an all-highs curve sits at drawdown 0, so all the y
    // values are the one baseline.
    expect(new Set(v.map((p) => p.y)).size).toBe(1);
  });

  it('labels the deepest trough with its depth, and the end of the curve with the total', () => {
    const html = draw([trade('a', DAY, 'win'), trade('b', 2 * DAY, 'loss'), trade('c', 3 * DAY, 'loss')]);
    expect(html).toContain('worst −2.0R');
    // +2 −1 −1 = exactly zero, which wears no sign.
    expect(html).toContain('>0.0R<');
  });

  it('omits the trough label when the curve never fell', () => {
    expect(draw([trade('a', DAY, 'win')])).not.toContain('worst');
  });

  it('survives every trade closing in the same second instead of dividing by zero', () => {
    const html = draw([trade('a', DAY, 'win'), trade('b', DAY, 'loss')]);
    const v = vertices(pathOf(html, 'eq-line')!);
    expect(v.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  it('holds every stroke at its CSS width whatever the container size', () => {
    // The viewBox is scaled by CSS, so without this a 2px line fattens on a
    // narrow screen and thins on a wide one.
    const html = draw([trade('a', DAY, 'win'), trade('b', 2 * DAY, 'loss')]);
    const strokes = html.match(/class="(eq-line|dd-line|eq-grid|eq-zero|eq-dot|dd-dot)"/g) ?? [];
    expect(strokes.length).toBeGreaterThan(0);
    for (const m of html.matchAll(/<(path|line|circle)([^>]*)>/g)) {
      const tag = m[2]!;
      if (/class="(eq-line|dd-line|eq-grid|eq-zero|eq-dot|dd-dot)"/.test(tag)) {
        expect(tag, tag).toContain('vector-effect="non-scaling-stroke"');
      }
    }
  });

  it('describes itself for a reader who cannot see it', () => {
    const html = draw([trade('a', DAY, 'win'), trade('b', 2 * DAY, 'loss')]);
    expect(html).toContain('role="img"');
    // React 19 hoists an SVG <title> child to <head> and leaves it empty, so
    // the name has to live on aria-label. This asserts it is really there.
    expect(html).toMatch(/aria-label="Cumulative result in R over 2 closed trades, ending at \+1\.00R/);
    expect(html).toContain('Show table');
  });

  it('carries no legend, because each panel plots one series', () => {
    expect(draw([trade('a', DAY, 'win')])).not.toContain('legend');
  });
});
