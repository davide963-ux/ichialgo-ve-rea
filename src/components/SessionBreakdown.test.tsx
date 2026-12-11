/**
 * The session panel, and the CSV it hands over.
 *
 * The CSV matters more than it looks: it leaves the app and gets opened in
 * a spreadsheet, where a shifted column is silent and a mangled timestamp is
 * worse than no file.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionBreakdown, toCsv } from './SessionBreakdown';
import type { StoredSignal } from '../hooks/useSignalHistory';

const utc = (y: number, m: number, d: number, h: number, min = 0) =>
  Math.floor(Date.UTC(y, m - 1, d, h, min) / 1000);

function sig(over: Partial<StoredSignal> = {}): StoredSignal {
  return {
    id: 'x',
    strategy: 'ichimoku',
    symbol: 'EUR/USD',
    timeframe: '30M',
    bar_time: utc(2026, 12, 10, 2),
    detected_at: utc(2026, 12, 10, 2),
    source: 'candle',
    direction: 'LONG',
    entry: 1.085,
    stop_loss: 1.08,
    stop_pips: 50,
    targets: [1.09, 1.095, 1.1],
    targets_hit: 0,
    exit_price: 1.08,
    exit_at: utc(2026, 12, 10, 4),
    result: 'sl',
    result_pips: -50,
    bars_held: 4,
    entry_type: 'breakout',
    kumo: null, kijun: null, tenkan: null, senkou_a: null, senkou_b: null,
    senkou_ahead_a: null, senkou_ahead_b: null, distance_pips: null,
    range_pips: null, cloud_pips: null, score: null, checks_total: null,
    checks: null, take_profit: null, break_even: null, target_times: null,
    banked_pips: null,
    ...over,
  } as StoredSignal;
}

const render = (signals: StoredSignal[]) =>
  renderToStaticMarkup(<SessionBreakdown signals={signals} />);

describe('SessionBreakdown', () => {
  it('says there is nothing rather than drawing an empty table', () => {
    const html = render([]);
    expect(html).toContain('No signals recorded yet');
    expect(html).not.toContain('<table');
  });

  it('puts each trade under the session its BAR opened in, not its exit', () => {
    // Opens in Tokyo (02:00 UTC), resolves in the overlap (14:00 UTC).
    const html = render([sig({ bar_time: utc(2026, 12, 10, 2), exit_at: utc(2026, 12, 10, 14) })]);
    // Pick the row out by <tr>: the panel's own prose names London before
    // the table does, so slicing the whole document on a word finds nothing.
    const row = (name: string) => html.split('<tr').find((r) => r.includes(`>${name}<`)) ?? '';
    expect(row('Tokyo')).toContain('−50.0');
    expect(row('London–NY overlap')).not.toContain('−50.0');
  });

  it('shows every session, including the ones nothing fired in', () => {
    const html = render([sig()]);
    for (const name of ['Sydney', 'Tokyo', 'London', 'London–NY overlap', 'New York', 'Off-hours']) {
      expect(html, name).toContain(name);
    }
  });

  it('totals the whole record in its own row', () => {
    const html = render([
      sig({ id: 'a', bar_time: utc(2026, 12, 10, 2), result_pips: 30 }),
      sig({ id: 'b', bar_time: utc(2026, 12, 10, 14), result_pips: -10 }),
    ]);
    expect(html).toContain('All sessions');
    expect(html).toContain('+20.0');
  });

  it('names the best and the worst session', () => {
    const html = render([
      sig({ id: 'a', bar_time: utc(2026, 12, 10, 2), result_pips: 30 }),
      sig({ id: 'b', bar_time: utc(2026, 12, 10, 14), result_pips: -10 }),
    ]);
    expect(html).toMatch(/Best: <strong>Tokyo<\/strong>/);
    expect(html).toMatch(/Worst: <strong>London–NY overlap<\/strong>/);
  });

  it('says the pip total assumes one lot size, because a pip is not one amount', () => {
    const html = render([
      sig({ id: 'a', bar_time: utc(2026, 12, 10, 2), result_pips: 30 }),
      sig({ id: 'b', bar_time: utc(2026, 12, 10, 14), result_pips: -10 }),
    ]);
    expect(html).toContain('one lot size everywhere');
  });

  it('disables the download for a session with nothing in it', () => {
    const html = render([sig({ bar_time: utc(2026, 12, 10, 2) })]);
    // Sydney fired nothing here, so its row carries a disabled control.
    expect(html).toContain('disabled');
  });

  it('does not label an empty row with the page-wide empty-state class', () => {
    // `.empty` is the full-page empty state: display:flex, 48px of padding.
    // On a <tr> it stacks every cell into a column. Caught in the browser,
    // never in a DOM-free render, so it is asserted on the markup instead.
    const html = render([sig()]);
    expect(html).not.toMatch(/class="session-row[^"]*\bempty\b/);
    expect(html).toContain('no-trades');
  });

  it('prints the session boundaries so the reader can check them', () => {
    const html = render([sig()]);
    expect(html).toContain('09:00–18:00 Tokyo');
    expect(html).toContain('08:00–17:00 New York');
  });
});

describe('toCsv', () => {
  it('writes a header and one line per trade', () => {
    const lines = toCsv([sig({ id: 'a' }), sig({ id: 'b' })]).trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('session,bar_time_utc');
  });

  it('ends with a newline, so the last row is not read as partial', () => {
    expect(toCsv([sig()]).endsWith('\n')).toBe(true);
  });

  it('carries the session and a UTC timestamp, not only a local one', () => {
    const csv = toCsv([sig({ bar_time: utc(2026, 12, 10, 2) })]);
    expect(csv).toContain('"tokyo"');
    expect(csv).toContain('"2026-12-10T02:00:00Z"');
  });

  it('quotes every field and doubles a quote inside one', () => {
    const csv = toCsv([sig({ symbol: 'EUR/USD', entry_type: 'a"b' })]);
    expect(csv).toContain('"EUR/USD"');
    expect(csv).toContain('"a""b"');
  });

  it('cannot be shifted by a comma in the data', () => {
    const csv = toCsv([sig({ entry_type: 'break,out' })]);
    const row = csv.trimEnd().split('\n')[1]!;
    // 18 quoted fields however many commas the data holds.
    expect(row.match(/"/g)!.length / 2).toBe(18);
    expect(row).toContain('"break,out"');
  });

  it('leaves a missing value empty instead of writing null', () => {
    const csv = toCsv([sig({ result: 'open', result_pips: null, exit_price: null, exit_at: null })]);
    expect(csv).not.toContain('null');
    expect(csv).toContain('""');
  });

  it('writes all three targets in their own columns', () => {
    const csv = toCsv([sig({ targets: [1.09, 1.095, 1.1] })]);
    expect(csv).toContain('"1.09","1.095","1.1"');
  });

  it('copes with a row that has no targets at all', () => {
    expect(() => toCsv([sig({ targets: null })])).not.toThrow();
  });
});
