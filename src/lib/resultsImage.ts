/**
 * The shareable results image, drawn to a canvas.
 *
 * WHY CANVAS AND NOT A REACT COMPONENT
 * ────────────────────────────────────
 * The page's components are SVG whose colours come from CSS custom
 * properties. Serialising one would lose both the fonts and the variables,
 * so the image would not look like the site it came from. Drawing here means
 * the colours are stated explicitly and the output is identical on every
 * machine, which is what a picture you are going to post needs to be.
 *
 * EVERYTHING IS IN PIPS, INCLUDING THE COMBINED TOTAL
 * ───────────────────────────────────────────────────
 * A USD/JPY pip and a EUR/USD pip are not the same amount of money, so a
 * combined total adds unlike things. It is what a signal channel quotes and
 * it is what was asked for, so the headline is the total — and the per-pair
 * split sits underneath it, where the parts stay visible.
 */

export interface CurvePoint {
  cum: number;
  value: number;
  won: boolean;
  label: string;
}

export interface PairLine {
  symbol: string;
  trades: number;
  wins: number;
  pips: number;
}

/** Instagram's three shapes. Portrait is the one that fills a feed. */
export type ImageFormat = 'portrait' | 'square' | 'story';

export const SIZES: Record<ImageFormat, { w: number; h: number; label: string }> = {
  portrait: { w: 1080, h: 1350, label: 'Post 4:5' },
  square: { w: 1080, h: 1080, label: 'Square 1:1' },
  story: { w: 1080, h: 1920, label: 'Story 9:16' },
};

export interface ImageSpec {
  /** "All pairs" or a single symbol. */
  title: string;
  /** "Monday 30 Nov 2026" or "24 – 30 Nov 2026". */
  period: string;
  /** "DAILY RESULTS" / "WEEKLY RESULTS". */
  kicker: string;
  format: ImageFormat;
  points: readonly CurvePoint[];
  byPair: readonly PairLine[];
  totalPips: number;
  trades: number;
  wins: number;
}

const INK = {
  bg: '#070d0b',
  panel: 'rgba(255,255,255,0.035)',
  line: 'rgba(255,255,255,0.09)',
  text: '#eef5f2',
  muted: '#8ba093',
  mint: '#67e3ae',
  green: '#39b982',
  red: '#f0616d',
};

const UI = "'Manrope', ui-sans-serif, system-ui, sans-serif";
const NUM = "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

const signed = (v: number, digits = 1) =>
  `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

/**
 * The Ichialgo logomark: two offset curves forming an Ichimoku cloud.
 *
 * The same geometry as KumoMark.tsx, on a 32-unit grid, scaled into place.
 * The SVG uses smooth-cubic (`S`) segments, whose first control point is the
 * reflection of the previous one — worked out here because canvas has no
 * equivalent command.
 */
function drawLogo(ctx: CanvasRenderingContext2D, x: number, y: number, size: number) {
  const s = size / 32;
  const P = (px: number, py: number) => [x + px * s, y + py * s] as const;
  ctx.save();

  // Rounded tile.
  const r = 7 * s;
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + size, y, x + size, y + size, r);
  ctx.arcTo(x + size, y + size, x, y + size, r);
  ctx.arcTo(x, y + size, x, y, r);
  ctx.arcTo(x, y, x + size, y, r);
  ctx.closePath();
  ctx.fillStyle = '#0d1512';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.10)';
  ctx.lineWidth = Math.max(1, s);
  ctx.stroke();

  // The cloud body between the two spans.
  ctx.beginPath();
  ctx.moveTo(...P(5, 21));
  ctx.bezierCurveTo(...P(10, 21), ...P(11, 12), ...P(16, 12));
  ctx.bezierCurveTo(...P(21, 12), ...P(22, 16), ...P(27, 9)); // S reflected
  ctx.lineTo(...P(27, 14));
  ctx.bezierCurveTo(...P(22, 20), ...P(20, 17), ...P(16, 17));
  ctx.bezierCurveTo(...P(12, 17), ...P(10, 25), ...P(5, 25)); // S reflected
  ctx.closePath();
  ctx.fillStyle = 'rgba(103,227,174,0.22)';
  ctx.fill();

  // Span A, then Span B.
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(...P(5, 21));
  ctx.bezierCurveTo(...P(10, 21), ...P(11, 12), ...P(16, 12));
  ctx.bezierCurveTo(...P(21, 12), ...P(22, 16), ...P(27, 9));
  ctx.strokeStyle = INK.mint;
  ctx.lineWidth = 1.8 * s;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(...P(5, 25));
  ctx.bezierCurveTo(...P(10, 25), ...P(12, 17), ...P(16, 17));
  ctx.bezierCurveTo(...P(20, 17), ...P(22, 20), ...P(27, 14));
  ctx.strokeStyle = INK.green;
  ctx.lineWidth = 1.2 * s;
  ctx.stroke();
  ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Draw the whole image. Returns the canvas, ready to show and to download. */
export function drawResults(canvas: HTMLCanvasElement, spec: ImageSpec, scale = 2): HTMLCanvasElement {
  const { w: W, h: H } = SIZES[spec.format];
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(scale, scale);
  ctx.textBaseline = 'alphabetic';

  const pad = 72;
  const positive = spec.totalPips >= 0;
  const accent = positive ? INK.mint : INK.red;

  // Background, with a wash behind the headline so the number sits in light.
  ctx.fillStyle = INK.bg;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, H * 0.3, 0, W / 2, H * 0.3, W * 0.85);
  glow.addColorStop(0, positive ? 'rgba(103,227,174,0.14)' : 'rgba(240,97,109,0.12)');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // ── brand ────────────────────────────────────────────────────────────
  let y = pad + 10;
  drawLogo(ctx, pad, y - 34, 56);
  ctx.fillStyle = INK.text;
  ctx.font = `800 30px ${UI}`;
  ctx.fillText('ICHIALGO', pad + 72, y + 8);
  ctx.fillStyle = INK.muted;
  ctx.font = `600 17px ${UI}`;
  ctx.textAlign = 'right';
  ctx.fillText(spec.kicker, W - pad, y + 6);
  ctx.textAlign = 'left';

  // ── headline ─────────────────────────────────────────────────────────
  y += 118;
  ctx.fillStyle = INK.muted;
  ctx.font = `600 24px ${UI}`;
  ctx.fillText(spec.period.toUpperCase(), pad, y);

  y += 108;
  ctx.fillStyle = accent;
  ctx.font = `800 132px ${NUM}`;
  const total = signed(spec.totalPips);
  ctx.fillText(total, pad, y);
  const totalW = ctx.measureText(total).width;
  ctx.fillStyle = INK.muted;
  ctx.font = `700 36px ${UI}`;
  ctx.fillText(' PIPS', pad + totalW + 10, y);

  y += 46;
  ctx.fillStyle = INK.text;
  ctx.font = `600 26px ${UI}`;
  const rate = spec.trades > 0 ? Math.round((spec.wins / spec.trades) * 100) : 0;
  ctx.fillText(
    spec.trades === 0
      ? 'No trades counted in this period'
      : `${spec.wins} of ${spec.trades} hit target  ·  ${rate}% win rate  ·  ${spec.title}`,
    pad,
    y,
  );

  // ── curve ────────────────────────────────────────────────────────────
  // Sized from what is left after the pair list, so every format fills.
  const pairRows = Math.min(spec.byPair.length, spec.format === 'square' ? 3 : 6);
  const listH = pairRows > 0 ? 34 + pairRows * 52 : 0;
  const footerH = 90;
  const top = y + 54;
  const chartH = H - top - listH - footerH - pad;

  ctx.fillStyle = INK.panel;
  roundRect(ctx, pad - 16, top - 16, W - (pad - 16) * 2, chartH + 32, 24);
  ctx.fill();

  if (spec.points.length > 0) {
    const series = [0, ...spec.points.map((p) => p.cum)];
    const lo = Math.min(...series, 0);
    const hi = Math.max(...series, 0);
    const span = hi - lo || 1;
    const yMin = lo - span * 0.18;
    const yMax = hi + span * 0.18;
    const cw = W - pad * 2;
    const X = (i: number) => pad + (i / (series.length - 1)) * cw;
    const Y = (v: number) => top + (1 - (v - yMin) / (yMax - yMin)) * chartH;

    // Zero line — the only reference that matters on an equity curve.
    ctx.strokeStyle = INK.line;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 7]);
    ctx.beginPath();
    ctx.moveTo(pad, Y(0));
    ctx.lineTo(pad + cw, Y(0));
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    series.forEach((v, i) => (i === 0 ? ctx.moveTo(X(i), Y(v)) : ctx.lineTo(X(i), Y(v))));
    ctx.lineTo(X(series.length - 1), Y(yMin));
    ctx.lineTo(X(0), Y(yMin));
    ctx.closePath();
    const fill = ctx.createLinearGradient(0, top, 0, top + chartH);
    fill.addColorStop(0, positive ? 'rgba(103,227,174,0.30)' : 'rgba(240,97,109,0.26)');
    fill.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = fill;
    ctx.fill();

    ctx.beginPath();
    series.forEach((v, i) => (i === 0 ? ctx.moveTo(X(i), Y(v)) : ctx.lineTo(X(i), Y(v))));
    ctx.strokeStyle = accent;
    ctx.lineWidth = 5;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    // A dot per trade, dropped once they would smear into the line.
    if (spec.points.length <= 40) {
      spec.points.forEach((p, i) => {
        ctx.beginPath();
        ctx.arc(X(i + 1), Y(p.cum), 7, 0, Math.PI * 2);
        ctx.fillStyle = INK.bg;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(X(i + 1), Y(p.cum), 5, 0, Math.PI * 2);
        ctx.fillStyle = p.won ? INK.green : INK.red;
        ctx.fill();
      });
    }
  } else {
    ctx.fillStyle = INK.muted;
    ctx.font = `600 26px ${UI}`;
    ctx.textAlign = 'center';
    ctx.fillText('No closed trades in this period', W / 2, top + chartH / 2);
    ctx.textAlign = 'left';
  }

  // ── per pair ─────────────────────────────────────────────────────────
  if (pairRows > 0) {
    /**
     * WHAT IS CUT MUST STILL BE COUNTED.
     *
     * The list is sorted best first, so a plain truncation drops the WORST
     * pairs — a losing pair would quietly vanish from a picture whose
     * headline is a profit, and the rows would no longer add up to the
     * total. When there is more than fits, the last row carries everything
     * else as one line instead.
     */
    const shown: PairLine[] =
      spec.byPair.length > pairRows
        ? (() => {
            const head = spec.byPair.slice(0, pairRows - 1);
            const rest = spec.byPair.slice(pairRows - 1);
            return [
              ...head,
              {
                symbol: `${rest.length} more`,
                trades: rest.reduce((a, r) => a + r.trades, 0),
                wins: rest.reduce((a, r) => a + r.wins, 0),
                pips: rest.reduce((a, r) => a + r.pips, 0),
              },
            ];
          })()
        : [...spec.byPair];

    let ry = top + chartH + 62;
    ctx.fillStyle = INK.muted;
    ctx.font = `700 18px ${UI}`;
    ctx.fillText('BY PAIR', pad, ry - 18);
    for (const p of shown) {
      ctx.fillStyle = INK.text;
      ctx.font = `700 27px ${UI}`;
      ctx.fillText(p.symbol, pad, ry + 20);

      ctx.fillStyle = INK.muted;
      ctx.font = `500 21px ${UI}`;
      ctx.fillText(`${p.wins}/${p.trades}`, pad + 190, ry + 20);

      ctx.textAlign = 'right';
      ctx.fillStyle = p.pips >= 0 ? INK.mint : INK.red;
      ctx.font = `700 28px ${NUM}`;
      ctx.fillText(signed(p.pips), W - pad, ry + 20);
      ctx.textAlign = 'left';

      ctx.strokeStyle = INK.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad, ry + 38);
      ctx.lineTo(W - pad, ry + 38);
      ctx.stroke();
      ry += 52;
    }
  }

  // ── footer ───────────────────────────────────────────────────────────
  ctx.fillStyle = INK.muted;
  ctx.font = `600 22px ${UI}`;
  ctx.fillText('ichialgo.world', pad, H - pad + 6);
  ctx.textAlign = 'right';
  ctx.font = `500 19px ${UI}`;
  ctx.fillText('Not financial advice', W - pad, H - pad + 6);
  ctx.textAlign = 'left';

  return canvas;
}
