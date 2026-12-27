/**
 * The page titles and descriptions search engines show.
 *
 * Nothing here can be seen by running the app locally — a duplicate title or
 * a description Google cuts off mid-sentence only shows up weeks later in a
 * search result — so the rules are checked here instead.
 */
import { describe, expect, it } from 'vitest';
import appSrc from '../App.tsx?raw';
import vercelJson from '../../vercel.json?raw';
import indexHtml from '../../index.html?raw';
import prerenderSrc from '../../scripts/prerender-seo.mjs?raw';
import { MAJOR_PAIRS, PAIRS, slugToPair } from './pairs';
import { RISK_WARNING, RISK_WARNING_TITLE } from './riskWarning';
import { ADMIN, absoluteUrl, HOME, homeJsonLd, indexablePages, NOT_FOUND, pairSeo, SITE_URL } from './seo';

const pages = indexablePages();

/** A broker requirement, so losing it has to fail a test rather than a review. */
describe('the risk warning', () => {
  it('is in the footer every route shares, and in the pages served before any script runs', () => {
    expect(appSrc).toContain('{RISK_WARNING_TITLE}:</strong> {RISK_WARNING}');
    expect(prerenderSrc).toContain('esc(seo.RISK_WARNING)');
    // Outside <Routes>, so no page can be without it.
    expect(appSrc.indexOf('<Footer />')).toBeGreaterThan(appSrc.indexOf('</Routes>'));
  });

  it('says what a CFD risk warning has to say, and claims no loss percentage', () => {
    expect(RISK_WARNING_TITLE).toBe('Risk warning');
    for (const must of ['CFDs', 'high risk of losing money', 'leverage', 'afford to lose', 'not investment advice', 'Past performance']) {
      expect(RISK_WARNING).toContain(must);
    }
    expect(RISK_WARNING).not.toContain('%');
  });
});

describe('seo', () => {
  it('lists every pair the scanner trades, plus home, the strategy, history, equity and the calculator', () => {
    expect(pages.map((p) => p.path)).toEqual(['/', '/strategy', ...PAIRS.map((p) => `/pair/${p.symbol.replace('/', '')}`), '/history', '/equity', '/calculator']);
    expect(PAIRS.length).toBe(MAJOR_PAIRS.length);
  });

  /**
   * The bug this exists for: /equity shipped as a real page while
   * vercel.json still carried a PERMANENT redirect sending it to the home
   * page, from the months it was a dead route. The edge redirect fires
   * before the file is ever served, so the page was unreachable in
   * production and completely fine everywhere else — the dev server, the
   * preview build and every test all route in the browser, where
   * vercel.json does not exist.
   */
  it('does not redirect away from any page it asks search engines to index', () => {
    const vercel = JSON.parse(vercelJson) as {
      redirects?: { source: string; destination: string }[];
      rewrites?: { source: string; destination: string }[];
    };
    const redirected = new Set((vercel.redirects ?? []).map((r) => r.source));
    const paths = pages.map((p) => p.path).filter((p): p is string => p !== null);
    for (const path of paths) {
      expect(redirected.has(path), `${path} is in the sitemap AND redirected away`).toBe(false);
    }
    // And every redirect has to land somewhere that exists, not on another
    // route that was quietly repurposed.
    const known = new Set([...paths, '/']);
    for (const r of vercel.redirects ?? []) {
      expect(known.has(r.destination), `${r.source} redirects to ${r.destination}, which is not a page`).toBe(true);
    }
  });

  it('gives every indexable page its own title and description', () => {
    expect(new Set(pages.map((p) => p.title)).size).toBe(pages.length);
    expect(new Set(pages.map((p) => p.description)).size).toBe(pages.length);
  });

  /** Google shows roughly 60 characters of a title and 160 of a description. */
  it('keeps titles and descriptions short enough not to be cut off', () => {
    for (const p of pages) {
      expect(p.title.length, p.title).toBeLessThanOrEqual(60);
      expect(p.description.length, p.description).toBeGreaterThanOrEqual(70);
      expect(p.description.length, p.description).toBeLessThanOrEqual(160);
    }
  });

  it('gives every indexable page visible text for the static HTML', () => {
    for (const p of pages) {
      expect(p.h1.length).toBeGreaterThan(0);
      expect(p.paragraphs.join(' ').length, p.path ?? '').toBeGreaterThan(150);
    }
  });

  it('only lists paths the app actually routes', () => {
    for (const p of pages) {
      if (p.path!.startsWith('/pair/')) {
        expect(slugToPair(p.path!.slice('/pair/'.length)), p.path!).toBeDefined();
        expect(appSrc).toContain('path="/pair/:slug"');
      } else {
        expect(appSrc, p.path!).toContain(`path="${p.path}"`);
      }
    }
  });

  it('keeps the operator page, the 404 and delisted pairs out of the index', () => {
    expect(ADMIN.index).toBe(false);
    expect(NOT_FOUND.index).toBe(false);
    expect(pairSeo('USD/CAD').index).toBe(false);
    expect(pairSeo('EUR/USD').index).toBe(true);
  });

  it('builds absolute URLs on the www host, which is where the apex redirects', () => {
    expect(SITE_URL).toBe('https://www.ichialgo.world');
    expect(absoluteUrl('/')).toBe('https://www.ichialgo.world/');
    expect(absoluteUrl('/history')).toBe('https://www.ichialgo.world/history');
  });

  it('describes the site in structured data', () => {
    const ld = homeJsonLd() as { '@graph': { '@type': string; url: string; description: string }[] };
    expect(ld['@graph'].map((n) => n['@type'])).toEqual(['WebSite', 'WebApplication']);
    for (const n of ld['@graph']) {
      expect(n.url).toBe(`${SITE_URL}/`);
      expect(n.description).toBe(HOME.description);
    }
  });

  /** scripts/prerender-seo.mjs fills these two; without them the build fails. */
  it('leaves index.html with the <title> and empty #root the build step fills', () => {
    expect(indexHtml).toMatch(/<title>[\s\S]*?<\/title>/);
    expect(indexHtml).toContain('<div id="root"></div>');
  });
});
