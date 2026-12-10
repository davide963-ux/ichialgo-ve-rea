/**
 * The equity curve and its underwater chart.
 *
 * TWO PANELS, ONE X AXIS — NEVER TWO Y AXES
 * ─────────────────────────────────────────
 * Equity and drawdown are both in R, but they are different measures and a
 * reader has to be able to read each on its own scale: a 2R drawdown is a
 * catastrophe on a 3R curve and a scratch on a 40R one. Two y scales drawn in
 * one frame is the single most misread chart there is — the crossing point is
 * an artefact of where the author put the zeroes. So this is two stacked
 * panels that SHARE the time axis, aligned to the same pixel grid, which is
 * the honest form of the same comparison.
 *
 * WHY TIME ON X AND NOT TRADE NUMBER
 * ──────────────────────────────────
 * Trade number would space the points evenly and make a quiet fortnight look
 * identical to a busy afternoon. The gaps are information — a flat stretch
 * because the scanner found nothing is a different fact from a flat stretch
 * because it was frozen — so the axis is real time and the gaps are left in.
 *
 * ONE SERIES PER PANEL, SO NO LEGEND
 * ──────────────────────────────────
 * There is nothing to tell apart; the titles say what is plotted. Identity
 * never rests on colour here. The two labelled points — the end of the curve
 * and the deepest trough — are direct labels, and everything else is in the
 * tooltip and the table.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EquityPoint, Drawdown } from '../lib/equity';

/**
 * The chart is drawn at ONE USER UNIT = ONE CSS PIXEL, against the width the
 * container actually has.
 *
 * The obvious alternative — a fixed viewBox scaled by CSS — is what this
 * started as, and on a phone it was unreadable: squeezing a 760-unit frame
 * into a 340px column scales the 10px axis labels down to about 4px. Nothing
 * can be done about that from CSS, because the text is inside the scaled
 * coordinate system. Measuring instead means the type is 10px everywhere and
 * only the data gets narrower, which is the thing that should.
 */
const DEFAULT_W = 760;
const H_EQUITY = 200;
/**
 * The underwater panel is shorter than the equity panel but not by much: at
 * 84 its padding ate all but ~36px of plot and four gridlines landed on top
 * of each other. It needs room to be a chart rather than a strip.
 */
const H_WATER = 124;
/** Below this the axis gutters are cut and the panel tags dropped. */
const NARROW = 520;

/** Observes the container's width. Falls back to DEFAULT_W off-DOM. */
function useMeasuredWidth(fallback: number) {
  const [width, setWidth] = useState(fallback);
  const node = useRef<HTMLDivElement | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    node.current = el;
    if (el !== null) setWidth(el.clientWidth || fallback);
  }, [fallback]);
  useEffect(() => {
    const el = node.current;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      const w = entry?.contentRect.width ?? 0;
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [Math.max(260, Math.round(width)), ref] as const;
}

const fmtR = (v: number, digits = 2) =>
  `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}R`;

const fmtDay = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

const fmtStamp = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/**
 * Round scale bounds outward to a readable step, so the gridlines land on
 * numbers a reader recognises instead of on the data's own extremes.
 */
function niceBounds(min: number, max: number, divisions = 4): { lo: number; hi: number; step: number } {
  const span = Math.max(max - min, 1);
  const raw = span / divisions;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  return { lo: Math.floor(min / step) * step, hi: Math.ceil(max / step) * step, step };
}

export interface EquityCurveProps {
  curve: EquityPoint[];
  maxDrawdown: Drawdown | null;
  /** Shown in the heading so the chart states its own unit. */
  unitNote: string;
}

export function EquityCurve({ curve, maxDrawdown, unitNote }: EquityCurveProps) {
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const [W, boxRef] = useMeasuredWidth(DEFAULT_W);
  const narrow = W < NARROW;
  /** Room at the top for the panel's own tag, and at the right for the
      end label. Both shrink on a phone, where there is none to spare. */
  const PAD = useMemo(
    () => ({ top: narrow ? 16 : 26, right: narrow ? 38 : 58, bottom: 22, left: narrow ? 32 : 44 }),
    [narrow],
  );

  const geom = useMemo(() => {
    if (curve.length === 0) return null;
    const t0 = curve[0]!.at;
    const t1 = curve[curve.length - 1]!.at;
    // A single point, or every trade closing in the same second, would make
    // the span zero and every x identical. Give it a nominal day.
    const span = t1 - t0 > 0 ? t1 - t0 : 86_400;

    const eqMin = Math.min(0, ...curve.map((p) => p.equity));
    const eqMax = Math.max(0, ...curve.map((p) => p.equity));
    const eq = niceBounds(eqMin, eqMax);
    const ddMax = Math.max(1, ...curve.map((p) => p.drawdown));
    // Fewer bands than the equity panel: it is shorter, and only has to give
    // the trough a scale to be read against. Two left 30% of the panel as
    // dead headroom above the deepest point.
    const dd = niceBounds(0, ddMax, 3);

    const plotW = W - PAD.left - PAD.right;
    const x = (at: number) => PAD.left + ((at - t0) / span) * plotW;

    const yIn = (v: number, height: number, lo: number, hi: number) => {
      const inner = height - PAD.top - PAD.bottom;
      return PAD.top + (1 - (v - lo) / (hi - lo)) * inner;
    };
    const yEq = (v: number) => yIn(v, H_EQUITY, eq.lo, eq.hi);
    const yDd = (v: number) => yIn(v, H_WATER, dd.lo, dd.hi);

    const ticks = (b: { lo: number; hi: number; step: number }) => {
      const out: number[] = [];
      for (let v = b.lo; v <= b.hi + b.step / 2; v += b.step) out.push(Number(v.toFixed(6)));
      return out;
    };

    return { t0, t1, span, eq, dd, x, yEq, yDd, plotW, eqTicks: ticks(eq), ddTicks: ticks(dd) };
  }, [curve, W, PAD]);

  if (curve.length === 0 || geom === null) {
    return (
      <div className="eq-chart" ref={boxRef}>
        <p className="muted">
          No closed trades yet, so there is no curve to draw. A trade joins it the moment price resolves it.
        </p>
      </div>
    );
  }

  const { x, yEq, yDd, eqTicks, ddTicks } = geom;

  /**
   * The curve starts at zero at the first trade's own close time rather than
   * at its result, so the first step is visible as a step.
   */
  const eqPath =
    `M ${x(curve[0]!.at).toFixed(2)} ${yEq(0).toFixed(2)} ` +
    curve.map((p) => `L ${x(p.at).toFixed(2)} ${yEq(p.equity).toFixed(2)}`).join(' ');
  const eqArea = `${eqPath} L ${x(curve[curve.length - 1]!.at).toFixed(2)} ${yEq(0).toFixed(2)} Z`;
  const ddArea =
    `M ${x(curve[0]!.at).toFixed(2)} ${yDd(0).toFixed(2)} ` +
    curve.map((p) => `L ${x(p.at).toFixed(2)} ${yDd(p.drawdown).toFixed(2)}`).join(' ') +
    ` L ${x(curve[curve.length - 1]!.at).toFixed(2)} ${yDd(0).toFixed(2)} Z`;

  const last = curve[curve.length - 1]!;
  const trough = maxDrawdown === null ? null : (curve.find((p) => p.at === maxDrawdown.troughAt) ?? null);
  const active = hover === null ? null : (curve[hover] ?? null);

  /** Nearest point to the pointer, in user units, over either panel. */
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = e.currentTarget;
    const box = svg.getBoundingClientRect();
    if (box.width === 0) return;
    const ux = ((e.clientX - box.left) / box.width) * W;
    let best = 0;
    let bestD = Infinity;
    curve.forEach((p, i) => {
      const d = Math.abs(x(p.at) - ux);
      if (d < bestD) { bestD = d; best = i; }
    });
    setHover(best);
  };

  const TOTAL_H = H_EQUITY + H_WATER;

  return (
    <div className="eq-chart" ref={boxRef}>
      <div className="eq-chart-head">
        <span className="eq-unit">{unitNote}</span>
        <button className="btn btn-ghost btn-xs" onClick={() => setTable((t) => !t)} aria-pressed={table}>
          {table ? 'Show chart' : 'Show table'}
        </button>
      </div>

      {!table && (
        <svg
          className="eq-svg"
          viewBox={`0 0 ${W} ${TOTAL_H}`}
          role="img"
          /**
           * aria-label, not an SVG <title> child: React 19 treats <title> as
           * document metadata and HOISTS it to <head>, which leaves the one
           * inside an <svg> rendered empty and the chart with no accessible
           * name at all. The component test asserts this name is present.
           */
          aria-label={
            `Cumulative result in R over ${curve.length} closed trades, ending at ${fmtR(last.equity)}, ` +
            `with the distance below the running peak beneath it.`
          }
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        >

          {/* ── Equity panel ─────────────────────────────────────────── */}
          {eqTicks.map((v) => (
            <g key={`eqt-${v}`}>
              <line
                x1={PAD.left}
                x2={W - PAD.right}
                y1={yEq(v)}
                y2={yEq(v)}
                className={v === 0 ? 'eq-zero' : 'eq-grid'}
                vectorEffect="non-scaling-stroke"
              />
              <text x={PAD.left - 7} y={yEq(v) + 3.5} className="eq-tick" textAnchor="end">
                {v === 0 ? '0' : v > 0 ? `+${v}` : `−${Math.abs(v)}`}
              </text>
            </g>
          ))}
          {!narrow && (
            <text x={PAD.left} y={PAD.top - 9} className="eq-panel-tag">
              cumulative
            </text>
          )}
          <path d={eqArea} className="eq-fill" />
          <path d={eqPath} className="eq-line" vectorEffect="non-scaling-stroke" />

          {/* The end of the curve, labelled directly: the one number a
              reader is looking for should not need a hover. */}
          <circle cx={x(last.at)} cy={yEq(last.equity)} r={4.5} className="eq-dot" vectorEffect="non-scaling-stroke" />
          <text
            x={x(last.at) + (narrow ? -9 : 9)}
            y={yEq(last.equity) + 4}
            className="eq-label"
            textAnchor={narrow ? 'end' : 'start'}
          >
            {fmtR(last.equity, 1)}
          </text>

          {/* ── Underwater panel ─────────────────────────────────────── */}
          <g transform={`translate(0 ${H_EQUITY})`}>
            {ddTicks.map((v) => (
              <g key={`ddt-${v}`}>
                <line
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={yDd(v)}
                  y2={yDd(v)}
                  className={v === 0 ? 'eq-zero' : 'eq-grid'}
                  vectorEffect="non-scaling-stroke"
                />
                <text x={PAD.left - 7} y={yDd(v) + 3.5} className="eq-tick" textAnchor="end">
                  {v === 0 ? '0' : `−${v}`}
                </text>
              </g>
            ))}
            <path d={ddArea} className="dd-fill" />
            <path
              d={ddArea.replace(/ L [\d.]+ [\d.]+ Z$/, '')}
              className="dd-line"
              vectorEffect="non-scaling-stroke"
            />
            {trough !== null && maxDrawdown !== null && (
              <>
                <circle cx={x(trough.at)} cy={yDd(trough.drawdown)} r={4.5} className="dd-dot" vectorEffect="non-scaling-stroke" />
                <text
                  x={Math.min(x(trough.at) + 9, W - PAD.right - 2)}
                  y={yDd(trough.drawdown) + 4}
                  className="eq-label neg"
                  textAnchor={x(trough.at) > W / 2 ? 'end' : 'start'}
                  dx={x(trough.at) > W / 2 ? -18 : 0}
                >
                  worst −{maxDrawdown.depth.toFixed(1)}R
                </text>
              </>
            )}
            <text x={PAD.left} y={H_WATER - 6} className="eq-axis">
              {fmtDay(geom.t0)}
            </text>
            <text x={W - PAD.right} y={H_WATER - 6} className="eq-axis" textAnchor="end">
              {fmtDay(geom.t1)}
            </text>
            {/* Top-left, in the gutter the top pad reserves. Anchoring it
                to the right edge put it outside the frame and it was
                clipped — there is nothing out there to clip against. */}
            {!narrow && (
              <text x={PAD.left} y={PAD.top - 9} className="eq-panel-tag">
                below peak
              </text>
            )}
          </g>

          {/* ── Crosshair, spanning both panels so one hover reads both ── */}
          {active !== null && (
            <g className="eq-hover" pointerEvents="none">
              <line
                x1={x(active.at)}
                x2={x(active.at)}
                y1={PAD.top}
                y2={TOTAL_H - PAD.bottom}
                vectorEffect="non-scaling-stroke"
              />
              <circle cx={x(active.at)} cy={yEq(active.equity)} r={4.5} className="eq-dot" vectorEffect="non-scaling-stroke" />
              <circle
                cx={x(active.at)}
                cy={H_EQUITY + yDd(active.drawdown)}
                r={4.5}
                className="dd-dot"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          )}
        </svg>
      )}

      {!table && active !== null && (
        <dl className="eq-readout" aria-live="off">
          <div>
            <dt>{fmtStamp(active.at)}</dt>
            <dd>
              {active.symbol} · {active.entryType ?? '—'} · {active.result.toUpperCase()}
            </dd>
          </div>
          <div>
            <dt>this trade</dt>
            <dd className={active.r > 0 ? 'pos' : active.r < 0 ? 'neg' : 'muted'}>{fmtR(active.r)}</dd>
          </div>
          <div>
            <dt>cumulative</dt>
            <dd className={active.equity > 0 ? 'pos' : active.equity < 0 ? 'neg' : 'muted'}>
              {fmtR(active.equity)}
            </dd>
          </div>
          <div>
            <dt>below peak</dt>
            <dd className={active.drawdown > 0 ? 'neg' : 'muted'}>
              {active.drawdown > 0 ? `−${active.drawdown.toFixed(2)}R` : '0 — at a high'}
            </dd>
          </div>
        </dl>
      )}

      {table && (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Every closed trade, oldest first, with the running balance in R</caption>
            <thead>
              <tr>
                <th>CLOSED</th>
                <th>PAIR</th>
                <th>RESULT</th>
                <th className="num">R</th>
                <th className="num">CUMULATIVE</th>
                <th className="num">BELOW PEAK</th>
              </tr>
            </thead>
            <tbody>
              {[...curve].reverse().map((p) => (
                <tr key={p.id}>
                  <td className="muted">{fmtStamp(p.at)}</td>
                  <td>{p.symbol}</td>
                  <td className="muted">{p.result.toUpperCase()}</td>
                  <td className={`num ${p.r > 0 ? 'pos' : p.r < 0 ? 'neg' : 'muted'}`}>{fmtR(p.r)}</td>
                  <td className={`num ${p.equity > 0 ? 'pos' : p.equity < 0 ? 'neg' : 'muted'}`}>
                    {fmtR(p.equity)}
                  </td>
                  <td className={`num ${p.drawdown > 0 ? 'neg' : 'muted'}`}>
                    {p.drawdown > 0 ? `−${p.drawdown.toFixed(2)}R` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
