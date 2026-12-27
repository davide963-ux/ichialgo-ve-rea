/**
 * Give every page its own HTML, so search engines and link previews see it.
 *
 *   dist/index.html (vite build) ──▶ dist/index.html            the home page
 *                                ├─▶ dist/history.html          one file per page,
 *                                ├─▶ dist/calculator.html       each with its own
 *                                ├─▶ dist/pair/EURUSD.html …    title, description,
 *                                ├─▶ dist/admin.html (noindex)  canonical, social tags
 *                                ├─▶ dist/404.html   (noindex)  and a static summary
 *                                ├─▶ dist/pair-shell.html       in #root
 *                                └─▶ dist/sitemap.xml
 *
 * vercel.json has `cleanUrls`, so /history is served from history.html and
 * an unknown path falls through to 404.html with a real 404 status. Before
 * this, a catch-all rewrite answered every URL — /robots.txt and
 * /sitemap.xml included — with the same empty page and a 200.
 *
 * The words come from src/config/seo.ts, which the app also reads at run
 * time, so the HTML a crawler gets and the tags a visitor's tab shows are the
 * same strings. It runs after `vite build`, on the HTML vite produced, so the
 * hashed script and stylesheet links are kept as they are.
 */
import { build } from 'esbuild';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

// ── load src/config/seo.ts ──────────────────────────────────────────────
const tmp = path.join(root, 'node_modules', '.cache', 'seo.bundle.mjs');
mkdirSync(path.dirname(tmp), { recursive: true });
await build({
  entryPoints: [path.join(root, 'src', 'config', 'seo.ts')],
  outfile: tmp,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'warning',
});
const seo = await import(`${pathToFileURL(tmp).href}?t=${Date.now()}`);
rmSync(tmp);

// ── helpers ─────────────────────────────────────────────────────────────
const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const template = readFileSync(path.join(dist, 'index.html'), 'utf8');
if (!/<title>[\s\S]*?<\/title>/.test(template) || !template.includes('<div id="root"></div>')) {
  throw new Error('prerender-seo: dist/index.html does not have the <title> and empty #root this script fills');
}

/** The links every pre-rendered page carries, so a crawler can find the rest. */
const nav = seo
  .indexablePages()
  .map((p) => `<li><a href="${esc(p.path)}">${esc(p.h1)}</a></li>`)
  .join('');

function head(page, { jsonLd } = {}) {
  const url = page.path ? seo.absoluteUrl(page.path) : null;
  const tags = [
    `<title>${esc(page.title)}</title>`,
    `<meta name="description" content="${esc(page.description)}" />`,
    `<meta name="robots" content="${page.index ? 'index, follow' : 'noindex, follow'}" />`,
    page.index && url ? `<link rel="canonical" href="${esc(url)}" />` : '',
    `<meta property="og:site_name" content="${esc(seo.SITE_NAME)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${esc(page.title)}" />`,
    `<meta property="og:description" content="${esc(page.description)}" />`,
    url ? `<meta property="og:url" content="${esc(url)}" />` : '',
    `<meta property="og:image" content="${esc(seo.OG_IMAGE)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${esc(page.title)}" />`,
    `<meta name="twitter:description" content="${esc(page.description)}" />`,
    `<meta name="twitter:image" content="${esc(seo.OG_IMAGE)}" />`,
    // `<` is escaped so no string in the data can close the script element.
    jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>` : '',
  ];
  return tags.filter(Boolean).join('\n    ');
}

/** A long-form page's body: the same sections the app renders. */
function sections(page) {
  const parts = (page.sections ?? []).map((s) => {
    const paras = (s.paragraphs ?? []).map((p) => `<p>${esc(p)}</p>`).join('');
    const bullets = s.bullets?.length ? `<ul>${s.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : '';
    const links = s.links?.length
      ? `<ul>${s.links.map((l) => `<li><a href="${esc(l.href)}" rel="noopener">${esc(l.label)}</a></li>`).join('')}</ul>`
      : '';
    return `<section><h2>${esc(s.heading)}</h2>${paras}${bullets}${links}</section>`;
  });
  if (page.faq?.length) {
    parts.push(
      `<section><h2>Questions</h2>${page.faq.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join('')}</section>`,
    );
  }
  return parts.join('');
}

function body(page) {
  const text = page.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('');
  return (
    `<div id="root"><main class="page" data-prerendered="true">` +
    `<div class="page-head"><div><h1>${esc(page.h1)}</h1>${text}</div></div>` +
    sections(page) +
    (page.index || page.path === null ? `<nav aria-label="Pages"><ul>${nav}</ul></nav>` : '') +
    `</main><footer class="footer"><p class="risk-warning"><strong>${esc(seo.RISK_WARNING_TITLE)}:</strong> ${esc(seo.RISK_WARNING)}</p></footer></div>`
  );
}

function render(page, opts) {
  return template
    .replace(/<title>[\s\S]*?<\/title>/, () => head(page, opts))
    .replace('<div id="root"></div>', () => body(page));
}

function write(rel, html) {
  const file = path.join(dist, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, html);
  return rel;
}

// ── pages ───────────────────────────────────────────────────────────────
const written = [];
for (const page of seo.indexablePages()) {
  const rel = page.path === '/' ? 'index.html' : `${page.path.slice(1)}.html`;
  const jsonLd = page.path === '/' ? seo.homeJsonLd() : page.path === '/strategy' ? seo.strategyJsonLd() : undefined;
  written.push(write(rel, render(page, { jsonLd })));
}
written.push(write('admin.html', render(seo.ADMIN)));
written.push(write('404.html', render(seo.NOT_FOUND)));
// Any other /pair/<slug> — a delisted pair whose history is still worth
// reading, or a lower-case slug. The app fills in the real tags once it
// knows the pair; until then it is kept out of the index.
written.push(
  write(
    'pair-shell.html',
    render({ ...seo.NOT_FOUND, path: null, title: `Pair | ${seo.SITE_NAME}`, description: seo.HOME.description, h1: 'Loading pair…' }),
  ),
);

// ── sitemap ─────────────────────────────────────────────────────────────
const today = new Date().toISOString().slice(0, 10);
const urls = seo
  .indexablePages()
  .map((p) => `  <url><loc>${esc(seo.absoluteUrl(p.path))}</loc><lastmod>${today}</lastmod></url>`)
  .join('\n');
written.push(
  write(
    'sitemap.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
  ),
);

console.log(`prerender-seo: wrote ${written.length} files: ${written.join(', ')}`);
