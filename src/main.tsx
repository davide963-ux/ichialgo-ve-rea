import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/global.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

/**
 * Register the service worker, for the installable app.
 *
 * AFTER the render and on `load`, so it never competes with the first paint
 * — the page is the product and the worker only makes the second visit
 * faster.
 *
 * In dev it is actively unregistered instead. A worker left over from a
 * production visit on the same origin would serve cached assets to the dev
 * server, which looks like code changes not taking effect and is a genuinely
 * horrible afternoon.
 */
if ('serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // An install that fails costs nothing: the site is a normal site.
      });
    });
  } else {
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
  }
}
