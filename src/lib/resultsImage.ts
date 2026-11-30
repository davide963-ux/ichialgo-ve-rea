/**
 * The shareable results image: a cumulative equity curve, drawn to a canvas.
 *
 * WHY CANVAS AND NOT THE EquityCurve COMPONENT
 * ────────────────────────────────────────────
 * That component is an interactive SVG whose colours come from CSS custom
 * properties. Serialising it would lose both the fonts and the variables, so
 * the image would not look like the page it came from. Drawing here instead
 * means the colours are stated explicitly and the output is identical on
 * every machine, which is what a picture you are going to post needs to be.
 *
 * WHY THE COMBINED CURVE IS IN R AND NOT IN PIPS
 * ──────────────────────────────────────────────
 * This project refuses, everywhere else, to add a USD/JPY pip to a EUR/USD
 * pip — they are different amounts of money and the history page has no
 * grand total for exactly that reason. An all-pairs curve in pips would be
 * that same mistake in a picture, and a picture travels further than a page.
 *
 * R — the result divided by the risk the trade actually took — is unit-free,
 * so it adds across pairs without lying. A single pair is drawn in pips,
 * because within one pair pips are comparable and are what a reader wants.
 */

export interface CurvePoint {
  /** Cumulative value after this trade. */
  cum: number;
  /** This trade's contribution. */
  value: number;
  won: boolean;
  label: string;
}

export interface ImageSpec {
  title: string;
  /** "Mon 30 Nov" or "24–30 Nov 2026". */
  period: string;
  /** 'R' or 'pips' — stated on the image, never left to be guessed. */
  unit: 'R' | 'pips';
  points: readonly CurvePoint[];
  trades: number;
  wins: number;
}

const INK = {
  bg: '#0b1310',
  panel: '#101c17',
  line: '#1f3329',
  text: '#e4ece8',
  muted: '#8ba093',
  mint: '#67e3ae',
  green: '#39b982',
  red: '#f0616d',
};

export const WIDTH = 1200;
export const HEIGHT = 675; // 16:9, the shape every chat app previews well

const fmt = (v: number, unit: 'R' | 'pips') =>
  `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(unit === 'R' ? 2 : 1)}${unit === 'R' ? 'R' : ''}`;

/**
 * Draw the whole image. Returns the canvas so the caller can show it and
 * download it without drawing twice.
 */
export function drawResults(canvas: HTMLCanvasElement, spec: ImageSpec, scale = 2): HTMLCanvasElement {
  canvas.width = WIDTH * scale;
  canvas.height = HEIGHT * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(scale, scale);
  ctx.textBaseline = 'alphabetic';

  // Background
  ctx.fillStyle = INK.bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  // ── header ───────────────────────────────────────────────────────────
  ctx.fillStyle = INK.mint;
  ctx.font = '700 15px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText('ICHIALGO', 56, 62);

  ctx.fillStyle = INK.text;
  ctx.font = '700 40px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(spec.title, 56, 112);

  ctx.fillStyle = INK.muted;
  ctx.font = '400 18px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(spec.period, 56, 142);

  const net = spec.points.length > 0 ? spec.points[spec.points.length - 1]!.cum : 0;
  const positive = net >= 0;

  // Headline figure, right-aligned.
  ctx.textAlign = 'right';
  ctx.fillStyle = positive ? INK.mint : INK.red;
  ctx.font = '700 52px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(fmt(net, spec.unit), WIDTH - 56, 112);
  ctx.fillStyle = INK.muted;
  ctx.font = '400 16px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(
    `${spec.wins} of ${spec.trades} reached a target`,
    WIDTH - 56,
    142,
  );
  ctx.textAlign = 'left';

  // ── plot ─────────────────────────────────────────────────────────────
  const pad = { left: 56, right: 56, top: 190, bottom: 92 };
  const w = WIDTH - pad.left - pad.right;
  const h = HEIGHT - pad.top - pad.bottom;

  ctx.fillStyle = INK.panel;
  roundRect(ctx, pad.left - 16, pad.top - 24, w + 32, h + 48, 14);
  ctx.fill();

  if (spec.points.length === 0) {
    ctx.fillStyle = INK.muted;
    ctx.font = '400 20px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No closed trades in this period.', WIDTH / 2, pad.top + h / 2);
    ctx.textAlign = 'left';
    footer(ctx, spec);
    return canvas;
  }

  // Start the series at zero so the first trade has something to move from.
  const series = [0, ...spec.points.map((p) => p.cum)];
  const lo = Math.min(...series, 0);
  const hi = Math.max(...series, 0);
  const span = hi - lo || 1;
  const yMin = lo - span * 0.15;
  const yMax = hi + span * 0.15;

  const x = (i: number) => pad.left + (i / (series.length - 1)) * w;
  const y = (v: number) => pad.top + (1 - (v - yMin) / (yMax - yMin)) * h;

  // Zero line — the only reference that matters on an equity curve.
  ctx.strokeStyle = INK.line;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 5]);
  ctx.beginPath();
  ctx.moveTo(pad.left, y(0));
  ctx.lineTo(pad.left + w, y(0));
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = INK.muted;
  ctx.font = '400 13px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('0', pad.left + w + 8, y(0) + 4);

  // Fill under the curve, then the curve itself.
  ctx.beginPath();
  series.forEach((v, i) => (i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v))));
  const stroke = ctx.getLineDash();
  ctx.lineTo(x(series.length - 1), y(yMin));
  ctx.lineTo(x(0), y(yMin));
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + h);
  grad.addColorStop(0, positive ? 'rgba(103,227,174,0.22)' : 'rgba(240,97,109,0.20)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.setLineDash(stroke);

  ctx.beginPath();
  series.forEach((v, i) => (i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v))));
  ctx.strokeStyle = positive ? INK.mint : INK.red;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // A dot per trade, coloured by whether it won. Dropped when the period is
  // busy enough that they would merge into a smear.
  if (spec.points.length <= 60) {
    spec.points.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(x(i + 1), y(p.cum), 3.5, 0, Math.PI * 2);
      ctx.fillStyle = p.won ? INK.green : INK.red;
      ctx.fill();
    });
  }

  footer(ctx, spec);
  return canvas;
}

function footer(ctx: CanvasRenderingContext2D, spec: ImageSpec) {
  ctx.fillStyle = INK.muted;
  ctx.font = '400 15px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(
    spec.unit === 'R'
      ? 'Cumulative R — result divided by the risk each trade took, so pairs add up honestly'
      : 'Cumulative pips',
    56,
    HEIGHT - 44,
  );
  ctx.textAlign = 'right';
  ctx.fillText('ichialgo.world', WIDTH - 56, HEIGHT - 44);
  ctx.textAlign = 'left';
}

function roundRect(ctx: CanvasRenderingContext2D, rx: number, ry: number, rw: number, rh: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(rx + r, ry);
  ctx.arcTo(rx + rw, ry, rx + rw, ry + rh, r);
  ctx.arcTo(rx + rw, ry + rh, rx, ry + rh, r);
  ctx.arcTo(rx, ry + rh, rx, ry, r);
  ctx.arcTo(rx, ry, rx + rw, ry, r);
  ctx.closePath();
}
