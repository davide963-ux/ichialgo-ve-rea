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

/**
 * How a font is named, because the two renderers cannot agree on it.
 *
 * In a browser, `ctx.font = "800 30px 'Manrope'"` picks the 800 face out of
 * the family. @napi-rs/canvas, which draws this same image server-side for
 * the Telegram post, does NOT: faces registered under one family name
 * collapse to whichever was registered last, whatever weight is asked for.
 * Measured, not assumed — Manrope 600/700/800 all came back at the same
 * width until each was registered under its own name.
 *
 * So the server registers one family PER WEIGHT and this interface is how
 * the drawing code asks for one without knowing which renderer it is in.
 * It returns the whole font shorthand rather than a family, because the
 * server's weight lives in the name and must not also appear in front of
 * it.
 */
export interface FontBook {
  ui(weight: number, px: number): string;
  num(weight: number, px: number): string;
}

/** The browser's answer: real families, weight in the shorthand. */
export const BROWSER_FONTS: FontBook = {
  ui: (weight, px) => `${weight} ${px}px 'Manrope', ui-sans-serif, system-ui, sans-serif`,
  num: (weight, px) =>
    `${weight} ${px}px 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace`,
};

/**
 * Every weight the image draws with. The server registers exactly these and
 * nothing else, so a weight added here without a font file shipped beside it
 * fails loudly in the parity test rather than silently falling back.
 *
 * IBM Plex Mono stops at 700. The headline number used to ask for 800, which
 * a browser fakes by smearing the 700 face and a server cannot — so the two
 * renderers could never have matched. It asks for 700 now, which is a real
 * face and very slightly lighter than what the admin page drew before.
 */
export const UI_WEIGHTS = [500, 600, 700, 800] as const;
export const NUM_WEIGHTS = [700] as const;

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
/**
 * The brand mark.
 *
 * `art` is the real logo, already decoded — a PNG cannot be loaded
 * synchronously in either renderer, so whoever calls in does the awaiting
 * and hands the result down. When it is absent the drawn mark below is used
 * instead: an image that still appears, in the house colours, beats a hole
 * where the logo should be because one asset did not load.
 */
function paintLogo(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  art: LogoArt | null,
) {
  if (art) {
    ctx.drawImage(art as CanvasImageSource, x, y, size, size);
    return;
  }
  drawLogo(ctx, x, y, size);
}

/**
 * Anything a 2D context will accept as an image. Deliberately loose: the
 * browser hands over an HTMLImageElement and @napi-rs/canvas its own Image,
 * and this module must not know which it is in.
 */
export type LogoArt = { width: number; height: number };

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

/**
 * Draw the whole image. Returns the canvas, ready to show and to download.
 *
 * The browser half: it owns the element and the 2D context, and hands both
 * to `paintResults`, which is the half the server shares. The split is one
 * line of real work and it is what stops the Telegram image and the admin
 * preview being two drawings of the same thing.
 */
export function drawResults(
  canvas: HTMLCanvasElement,
  spec: ImageSpec,
  scale = 2,
  logo: LogoArt | null = null,
): HTMLCanvasElement {
  const { w: W, h: H } = SIZES[spec.format];
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  paintResults(ctx, spec, { scale, logo });
  return canvas;
}

/**
 * Decode the brand mark for the browser, once.
 *
 * Cached as a PROMISE rather than an image so that several draws racing on
 * first paint share one load instead of starting three. Resolves to null on
 * failure, because a results image without its logo is still a results
 * image and an unhandled rejection here would take the admin page with it.
 *
 * Same origin, so drawing it does not taint the canvas — the admin page
 * still downloads the PNG with toBlob afterwards.
 */
let logoPromise: Promise<LogoArt | null> | null = null;
export function loadLogo(src = LOGO_SRC): Promise<LogoArt | null> {
  if (logoPromise) return logoPromise;
  logoPromise = new Promise((resolve) => {
    if (typeof Image === 'undefined') return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
  return logoPromise;
}

/** Where the mark lives, for both the page and the server renderer. */
export const LOGO_SRC = '/logo-mark.png';

/**
 * Every mark on the image, against any 2D context.
 *
 * Typed against the browser's context because that is the shape it is
 * written to; @napi-rs/canvas provides a compatible one for the subset used
 * here, which is plain Canvas 2D throughout — no DOM, no images, no
 * filters. `fonts` is the one thing the two renderers genuinely disagree
 * about; see FontBook.
 */
export interface PaintOptions {
  scale?: number;
  fonts?: FontBook;
  /** The decoded brand mark, or null to draw the fallback. */
  logo?: LogoArt | null;
}

export function paintResults(ctx: CanvasRenderingContext2D, spec: ImageSpec, opts: PaintOptions = {}): void {
  const { scale = 2, fonts: F = BROWSER_FONTS, logo = null } = opts;
  const { w: W, h: H } = SIZES[spec.format];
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
  /**
   * 68px, centred on the wordmark's cap height rather than on its baseline.
   * The drawn fallback was a filled badge and carried at 56; the real mark
   * is an open shape with transparent outlines, so it reads lighter and
   * needs the extra size to hold its own beside 30px at weight 800.
   */
  const MARK = 68;
  paintLogo(ctx, pad, y - 37, MARK, logo);
  ctx.fillStyle = INK.text;
  ctx.font = F.ui(800, 30);
  ctx.fillText('ICHIALGO', pad + MARK + 16, y + 8);
  ctx.fillStyle = INK.muted;
  ctx.font = F.ui(600, 17);
  ctx.textAlign = 'right';
  ctx.fillText(spec.kicker, W - pad, y + 6);
  ctx.textAlign = 'left';

  // ── headline ─────────────────────────────────────────────────────────
  y += 118;
  ctx.fillStyle = INK.muted;
  ctx.font = F.ui(600, 24);
  ctx.fillText(spec.period.toUpperCase(), pad, y);

  y += 108;
  ctx.fillStyle = accent;
  ctx.font = F.num(700, 132);
  const total = signed(spec.totalPips);
  ctx.fillText(total, pad, y);
  const totalW = ctx.measureText(total).width;
  ctx.fillStyle = INK.muted;
  ctx.font = F.ui(700, 36);
  ctx.fillText(' PIPS', pad + totalW + 10, y);

  y += 46;
  ctx.fillStyle = INK.text;
  ctx.font = F.ui(600, 26);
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
    ctx.font = F.ui(600, 26);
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
    ctx.font = F.ui(700, 18);
    ctx.fillText('BY PAIR', pad, ry - 18);
    for (const p of shown) {
      ctx.fillStyle = INK.text;
      ctx.font = F.ui(700, 27);
      ctx.fillText(p.symbol, pad, ry + 20);

      ctx.fillStyle = INK.muted;
      ctx.font = F.ui(500, 21);
      ctx.fillText(`${p.wins}/${p.trades}`, pad + 190, ry + 20);

      ctx.textAlign = 'right';
      ctx.fillStyle = p.pips >= 0 ? INK.mint : INK.red;
      ctx.font = F.num(700, 28);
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
  ctx.font = F.ui(600, 22);
  ctx.fillText('ichialgo.world', pad, H - pad + 6);
  ctx.textAlign = 'right';
  ctx.font = F.ui(500, 19);
  ctx.fillText('Not financial advice', W - pad, H - pad + 6);
  ctx.textAlign = 'left';
}
