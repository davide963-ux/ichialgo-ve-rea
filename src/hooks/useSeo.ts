/**
 * Keep the page's title and meta tags right as the visitor moves around.
 *
 * The build writes the right tags into each page's HTML (see
 * scripts/prerender-seo.mjs), but this is a single-page app: going from the
 * dashboard to /history does not load history.html, it swaps components.
 * Without this, the tab would keep the first page's title, and so would any
 * crawler that renders JavaScript and follows links inside the app.
 *
 * Every string comes from config/seo.ts, the same place the build reads.
 */
import { useEffect } from 'react';
import { absoluteUrl, OG_IMAGE, SITE_NAME, type PageSeo } from '../config/seo';

function setMeta(attr: 'name' | 'property', key: string, content: string | null) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (content === null) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function setCanonical(href: string | null) {
  let el = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (href === null) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('link');
    el.rel = 'canonical';
    document.head.appendChild(el);
  }
  el.href = href;
}

/** Apply a page's tags to the document. Exported for tests. */
export function applySeo(page: PageSeo) {
  const url = page.path ? absoluteUrl(page.path) : null;
  document.title = page.title;
  setMeta('name', 'description', page.description);
  setMeta('name', 'robots', page.index ? 'index, follow' : 'noindex, follow');
  setCanonical(page.index ? url : null);
  setMeta('property', 'og:site_name', SITE_NAME);
  setMeta('property', 'og:title', page.title);
  setMeta('property', 'og:description', page.description);
  setMeta('property', 'og:url', url);
  setMeta('property', 'og:image', OG_IMAGE);
  setMeta('name', 'twitter:title', page.title);
  setMeta('name', 'twitter:description', page.description);
}

export function useSeo(page: PageSeo) {
  useEffect(() => applySeo(page), [page]);
}
