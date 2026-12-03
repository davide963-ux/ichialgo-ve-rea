/**
 * The results image, drawn server-side for the Telegram post.
 *
 * ONE DRAWING, TWO RENDERERS
 * ──────────────────────────
 * Every mark is made by `paintResults`, the same function the admin page
 * previews with, reached through the strategy bundle. Nothing about the
 * layout lives here. If this file ever starts deciding what the image looks
 * like, the preview has stopped being a preview.
 *
 * WHY THE FONTS ARE REGISTERED ONE PER WEIGHT
 * ───────────────────────────────────────────
 * A browser reads `800 30px 'Manrope'` and picks the 800 face out of the
 * family. @napi-rs/canvas does not: faces registered under a single family
 * name collapse to whichever was registered last, whatever weight is asked
 * for. That was measured, not assumed — Manrope 600, 700 and 800 all
 * returned the same text width until each was given its own name, and
 * registering them unaliased was worse still, because the files declare
 * themselves as "Manrope ExtraLight" and matched nothing at all.
 *
 * So each weight gets its own family, and FontBook is how the shared
 * drawing code asks for one without knowing which renderer it is in.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { NUM_WEIGHTS, SIZES, UI_WEIGHTS, paintResults } from './strategy.bundle.mjs';

/**
 * The font files, read through import.meta.url rather than a path relative
 * to the process. A serverless function's working directory is not the
 * repository root, and a font that silently fails to load does not throw —
 * it falls back, and the image comes out subtly wrong in a way only a
 * pixel comparison would catch.
 */
const fontPath = (name) => fileURLToPath(new URL(`../assets/fonts/${name}`, import.meta.url));

const UI_FAMILY = (weight) => `IAUI${weight}`;
const NUM_FAMILY = (weight) => `IANUM${weight}`;

let registered = false;

/** Register every weight the image draws with. Idempotent. */
export function registerFonts() {
  if (registered) return;
  for (const w of UI_WEIGHTS) {
    const file = fontPath(`manrope-latin-${w}-normal.woff2`);
    // Read first so a missing file is an ENOENT naming the path, rather
    // than a quiet fallback that only shows up as a wonky image.
    readFileSync(file);
    GlobalFonts.registerFromPath(file, UI_FAMILY(w));
  }
  for (const w of NUM_WEIGHTS) {
    const file = fontPath(`ibm-plex-mono-latin-${w}-normal.woff2`);
    readFileSync(file);
    GlobalFonts.registerFromPath(file, NUM_FAMILY(w));
  }
  registered = true;
}

/**
 * The server's FontBook.
 *
 * The weight is in the NAME, so the shorthand asks for 400 — a weight the
 * single registered face does not have either, which is the point: there is
 * one face per family and nothing to choose between.
 */
export const SERVER_FONTS = {
  ui: (weight, px) => `400 ${px}px ${UI_FAMILY(weight)}`,
  num: (weight, px) => `400 ${px}px ${NUM_FAMILY(weight)}`,
};

/**
 * The brand mark, decoded once per instance.
 *
 * Cached as a PROMISE so that concurrent requests on a warm instance share
 * one decode rather than each doing their own, and resolved to null on
 * failure: a results image without its logo is still a results image, and
 * a missing asset must not turn a daily post into a 500.
 *
 * Read from public/ — the same file the website serves at /logo-mark.png,
 * so the page and the picture cannot show different logos. vercel.json
 * ships it with the functions, as it does the fonts.
 */
let logoPromise = null;
export function loadLogo() {
  if (logoPromise) return logoPromise;
  const file = fileURLToPath(new URL('../public/logo-mark.png', import.meta.url));
  logoPromise = loadImage(file).catch((err) => {
    console.warn(`results image: brand mark did not load (${err?.message || err})`);
    return null;
  });
  return logoPromise;
}

/**
 * Render a spec to PNG bytes.
 *
 * `scale` is 1 here where the browser uses 2: SIZES already gives the final
 * pixel dimensions the image is posted at, and the admin page draws at 2x
 * only because it is displaying into a CSS-sized element. Rendering at 2x
 * would post a 2160px image for no gain.
 */
export async function renderResultsPng(spec, scale = 1) {
  registerFonts();
  const logo = await loadLogo();
  const { w, h } = SIZES[spec.format];
  const canvas = createCanvas(w * scale, h * scale);
  const ctx = canvas.getContext('2d');
  paintResults(ctx, spec, { scale, fonts: SERVER_FONTS, logo });
  return canvas.toBuffer('image/png');
}
