/**
 * Production server: built UI (dist/) + read-only market-data proxy.
 *   npm run build && npm start
 *
 * Binds to 127.0.0.1 by default. The proxy holds your Twelve Data API keys,
 * so only expose it publicly behind authentication (VPN, basic auth, etc).
 */
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createMarketDataApi } from './api.mjs';
import { createHistoryApi } from './historyApi.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../dist');
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || '127.0.0.1';

const api = createMarketDataApi(process.env);
const history = createHistoryApi();
const app = express();
app.disable('x-powered-by');
// Before the proxy: it 403s anything it does not recognise.
app.use(history.middleware);
app.use(api.middleware);
// The same routing as vercel.json: each page has its own pre-rendered HTML
// (scripts/prerender-seo.mjs), found by clean URL — /history is
// history.html — so crawlers get that page's title and text. Any other
// /pair/<slug> gets the pair shell; anything else is a real 404.
for (const [from, to] of [['/backtest', '/history'], ['/results', '/history'], ['/performance', '/history'], ['/equity', '/']]) {
  app.get(from, (_req, res) => res.redirect(308, to));
}
app.use(express.static(dist, { index: 'index.html', extensions: ['html'], maxAge: '1h' }));
app.get(/^\/pair\/[^/]+\/?$/, (_req, res) => res.sendFile(path.join(dist, 'pair-shell.html')));
app.use((_req, res) => res.status(404).sendFile(path.join(dist, '404.html')));

app.listen(port, host, () => {
  const { twelvedata } = api.config;
  const n = twelvedata.keys.length;
  console.log(`Ichialgo → http://${host}:${port}`);
  console.log(
    `Twelve Data: ${n === 0 ? 'not configured' : `${n} API key${n > 1 ? 's' : ''} pooled ` +
      `(${twelvedata.creditsPerMinute * n} credits/min, ` +
      `${twelvedata.creditsPerDay ? `${twelvedata.creditsPerDay * n}/day` : 'no daily cap'})`}`,
  );
});
