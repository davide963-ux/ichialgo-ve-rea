/**
 * The public notice that the scanner is standing aside.
 *
 * Without it a freeze looks exactly like a quiet market, and the only
 * person who can tell the difference is the one who set it.
 */
import { describe, expect, it } from 'vitest';
import { FreezeNotice } from './FreezeNotice';

/** Render to a string without a DOM: enough to assert what it says. */
import { renderToStaticMarkup } from 'react-dom/server';

const nowSec = () => Math.floor(Date.now() / 1000);

const render = (freezes: { start: number; end: number; note?: string }[]) =>
  renderToStaticMarkup(<FreezeNotice freezes={freezes} />);

describe('FreezeNotice', () => {
  it('says nothing when no window is set', () => {
    expect(render([])).toBe('');
  });

  /** A window that has already finished is housekeeping, not news. */
  it('says nothing about a window that has ended', () => {
    expect(render([{ start: nowSec() - 7200, end: nowSec() - 3600, note: 'NFP' }])).toBe('');
  });

  it('announces a window that is running now', () => {
    const html = render([{ start: nowSec() - 300, end: nowSec() + 900, note: 'FOMC' }]);
    expect(html).toContain('Scanning is paused');
    expect(html).toContain('FOMC');
    expect(html).toContain('is-active');
  });

  it('announces one that has not started yet', () => {
    const html = render([{ start: nowSec() + 3600, end: nowSec() + 5400, note: 'US CPI' }]);
    expect(html).toContain('Scanning pauses');
    expect(html).toContain('US CPI');
    expect(html).not.toContain('is-active');
  });

  /** Open positions keep running — people must not think they were closed. */
  it('says open trades are unaffected while paused', () => {
    const html = render([{ start: nowSec() - 60, end: nowSec() + 600 }]);
    expect(html).toContain('Open trades are unaffected');
  });

  it('copes with a window that has no note', () => {
    const html = render([{ start: nowSec() - 60, end: nowSec() + 600 }]);
    expect(html).toContain('Scanning is paused');
    expect(html).not.toContain('undefined');
  });

  /** A running window outranks a later one. */
  it('prefers the active window over the next one', () => {
    const html = render([
      { start: nowSec() + 7200, end: nowSec() + 9000, note: 'Later' },
      { start: nowSec() - 60, end: nowSec() + 600, note: 'Now' },
    ]);
    expect(html).toContain('Now');
    expect(html).not.toContain('Later');
  });

  it('picks the soonest of several upcoming windows', () => {
    const html = render([
      { start: nowSec() + 7200, end: nowSec() + 9000, note: 'Later' },
      { start: nowSec() + 1800, end: nowSec() + 3600, note: 'Sooner' },
    ]);
    expect(html).toContain('Sooner');
    expect(html).not.toContain('Later');
  });

  /** The note is operator free text on a public page. React escapes it. */
  it('escapes a note rather than rendering it as markup', () => {
    const html = render([{ start: nowSec() - 60, end: nowSec() + 600, note: '<img src=x onerror=alert(1)>' }]);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  /** UTC is shown too, because Telegram and the history use it. */
  it('gives UTC alongside the local time', () => {
    const end = nowSec() + 600;
    const html = render([{ start: nowSec() - 60, end }]);
    expect(html).toContain(new Date(end * 1000).toISOString().slice(11, 16));
    expect(html).toContain('UTC');
  });

  it('is a status region, so a screen reader is told', () => {
    expect(render([{ start: nowSec() - 60, end: nowSec() + 600 }])).toContain('role="status"');
  });
});
