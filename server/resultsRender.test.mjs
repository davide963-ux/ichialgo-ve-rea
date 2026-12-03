/**
 * The server-side image renderer.
 *
 * It cannot assert that the picture is BEAUTIFUL — that was checked by
 * rendering the same spec in a browser and in Node and diffing the pixels,
 * which needs Chromium and a dev server and so does not live here. What
 * lives here is everything that would silently produce a wrong picture:
 * a weight whose font file was never shipped, and a renderer that quietly
 * emits nothing.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NUM_WEIGHTS, UI_WEIGHTS } from './strategy.bundle.mjs';
import { SERVER_FONTS, registerFonts, renderResultsPng } from './resultsRender.mjs';

const font = (name) => fileURLToPath(new URL(`../assets/fonts/${name}`, import.meta.url));

const spec = (over = {}) => ({
  title: 'All pairs',
  period: 'Monday 1 Dec 2026',
  kicker: 'DAILY RESULTS',
  format: 'square',
  totalPips: 42.5,
  trades: 5,
  wins: 3,
  points: [
    { cum: 10, value: 10, won: true, label: 'EUR/USD TP1' },
    { cum: -5, value: -15, won: false, label: 'GBP/USD SL' },
    { cum: 42.5, value: 47.5, won: true, label: 'USD/JPY TP3' },
  ],
  byPair: [
    { symbol: 'USD/JPY', trades: 2, wins: 2, pips: 47.5 },
    { symbol: 'EUR/USD', trades: 1, wins: 1, pips: 10 },
  ],
  ...over,
});

/** Width and height out of a PNG's IHDR, so "it rendered" is not a guess. */
function pngSize(buf) {
  expect(buf.subarray(0, 8).toString('hex'), 'PNG magic').toBe('89504e470d0a1a0a');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

describe('the fonts the image needs', () => {
  /**
   * The realistic regression: someone adds `F.ui(400, 20)` to the drawing
   * and the server has no 400 face. @napi-rs/canvas does not throw for a
   * missing family — it falls back, the metrics change, and the layout
   * shifts. This fails instead.
   */
  it('ships a file for every weight the image draws with', () => {
    for (const w of UI_WEIGHTS) {
      expect(existsSync(font(`manrope-latin-${w}-normal.woff2`)), `Manrope ${w}`).toBe(true);
    }
    for (const w of NUM_WEIGHTS) {
      expect(existsSync(font(`ibm-plex-mono-latin-${w}-normal.woff2`)), `IBM Plex Mono ${w}`).toBe(true);
    }
  });

  /**
   * IBM Plex Mono stops at 700. The headline number used to ask for 800,
   * which a browser fakes and a server cannot, so the two renderers could
   * never have matched. Pinned so nobody puts it back.
   */
  it('asks the mono face for no weight it does not have', () => {
    for (const w of NUM_WEIGHTS) expect(w).toBeLessThanOrEqual(700);
  });

  it('registers without throwing, and is idempotent', () => {
    expect(() => {
      registerFonts();
      registerFonts();
    }).not.toThrow();
  });

  /**
   * The weight lives in the family NAME, not in front of it. A browser
   * picks a weight out of a family; @napi-rs/canvas does not — faces under
   * one family collapse to whichever registered last. This is the whole
   * reason FontBook exists, so it is worth stating in a test.
   */
  it('puts the weight in the family name, not the shorthand', () => {
    expect(SERVER_FONTS.ui(800, 30)).toBe('400 30px IAUI800');
    expect(SERVER_FONTS.num(700, 132)).toBe('400 132px IANUM700');
    expect(SERVER_FONTS.ui(600, 17)).not.toContain('600 17px');
  });
});

describe('renderResultsPng', () => {
  it('draws a real PNG at the format\'s size', async () => {
    const { w, h } = pngSize(await renderResultsPng(spec()));
    expect({ w, h }).toEqual({ w: 1080, h: 1080 });
  });

  it('honours the other formats', async () => {
    expect(pngSize(await renderResultsPng(spec({ format: 'portrait' })))).toEqual({ w: 1080, h: 1350 });
    expect(pngSize(await renderResultsPng(spec({ format: 'story' })))).toEqual({ w: 1080, h: 1920 });
  });

  /** A quiet day still has to produce a picture, not an exception. */
  it('draws an empty period rather than throwing', async () => {
    const buf = await renderResultsPng(spec({ points: [], byPair: [], trades: 0, wins: 0, totalPips: 0 }));
    expect(pngSize(buf)).toEqual({ w: 1080, h: 1080 });
  });

  it('draws a losing period', async () => {
    const buf = await renderResultsPng(
      spec({ totalPips: -31.4, wins: 1, points: [{ cum: -31.4, value: -31.4, won: false, label: 'x' }] }),
    );
    expect(buf.length).toBeGreaterThan(1000);
  });

  /**
   * Not a blank canvas. A renderer that registered no fonts and drew
   * nothing would still emit a valid PNG of the right size, so size alone
   * is not evidence that anything was painted.
   */
  it('paints something, not an empty canvas', async () => {
    const drawn = await renderResultsPng(spec());
    const blank = await renderResultsPng(spec({ points: [], byPair: [], trades: 0, wins: 0, totalPips: 0 }));
    expect(drawn.length).not.toBe(blank.length);
    expect(drawn.length).toBeGreaterThan(20_000);
  });
});
