/**
 * The EA feed's shape, and who may read it.
 *
 * This payload is read by software on other people's terminals that updates
 * when they choose to update it, so the shape is a promise rather than an
 * implementation detail. These tests are what that promise is made of.
 */
import { describe, expect, it } from 'vitest';
import { EA_VERSION, eaPayload, eaSignal, eaTokenOk } from './eaFeed.mjs';

const row = (over = {}) => ({
  id: 'ichimoku|EUR/USD|30M|1796218200',
  symbol: 'EUR/USD',
  direction: 'SHORT',
  entry: 1.0853,
  stop_loss: 1.08645,
  take_profit: 1.08186,
  targets: [1.08415, 1.08301, 1.08186],
  targets_hit: null,
  break_even_stop: 1.0852,
  break_even_at: null,
  bar_time: 1796218200,
  ...over,
});

describe('eaSignal', () => {
  it('carries exactly what an EA needs to mirror a trade', () => {
    expect(eaSignal(row())).toEqual({
      id: 'ichimoku|EUR/USD|30M|1796218200',
      pair: 'EURUSD',
      bar: 1796218200,
      side: 'SELL',
      entry: 1.0853,
      sl: 1.08645,
      tp: [1.08415, 1.08301, 1.08186],
      hit: 0,
      be: false,
    });
  });

  it('strips the slash, because a broker symbol has none', () => {
    expect(eaSignal(row({ symbol: 'USD/JPY' })).pair).toBe('USDJPY');
  });

  it('speaks the terminal\'s words for a side', () => {
    expect(eaSignal(row({ direction: 'LONG' })).side).toBe('BUY');
    expect(eaSignal(row({ direction: 'SHORT' })).side).toBe('SELL');
  });

  it('reports a recorded break-even with the stop to move to', () => {
    const s = eaSignal(row({ break_even_at: 1796228126, break_even_stop: 1.0852 }));
    expect(s.be).toBe(true);
    expect(s.beStop).toBe(1.0852);
  });

  /**
   * `be` means "the site recorded the move", not "the stop should be there".
   * The EA mirrors rather than deriving, so a recorded move with no price to
   * move to is not actionable and must not read as one.
   */
  it('does not claim break-even without a stop to move to', () => {
    const s = eaSignal(row({ break_even_at: 1796228126, break_even_stop: null }));
    expect(s.be).toBe(false);
    expect(s.beStop).toBeUndefined();
  });

  it('counts a banked target, treating null as none', () => {
    expect(eaSignal(row({ targets_hit: 2 })).hit).toBe(2);
    expect(eaSignal(row({ targets_hit: null })).hit).toBe(0);
  });

  it('falls back to the single take-profit on a pre-scaling row', () => {
    expect(eaSignal(row({ targets: null })).tp).toEqual([1.08186]);
  });

  /**
   * THE REASON THIS FILTERS RATHER THAN NULLS.
   *
   * MQL5 has no null. Whatever a JSON parser written in it does with one,
   * what reaches OrderSend is a number, and 0.0 is a valid price to send:
   * a stop-loss at 0.00000 is a position with no stop at all. So a row that
   * cannot be traded is left out of the feed entirely.
   */
  describe('leaves out a row it cannot describe safely', () => {
    const cases = {
      'no entry': { entry: null },
      'zero entry': { entry: 0 },
      'no stop': { stop_loss: null },
      'zero stop': { stop_loss: 0 },
      'no targets at all': { targets: null, take_profit: null },
      'a target that is not a price': { targets: [1.084, null, 1.082] },
      'a zero target': { targets: [1.084, 0, 1.082] },
      'no symbol': { symbol: null },
      'no id': { id: null },
      'a direction it does not know': { direction: 'FLAT' },
    };
    for (const [why, over] of Object.entries(cases)) {
      it(why, () => expect(eaSignal(row(over))).toBeNull());
    }
  });
});

describe('eaPayload', () => {
  it('is versioned, stamped, and holds only tradeable rows', () => {
    const out = eaPayload([row(), row({ id: 'bad', entry: null })], { now: 1796251716_000 });
    expect(out.v).toBe(EA_VERSION);
    expect(out.serverTime).toBe(1796251716);
    expect(out.open).toHaveLength(1);
  });

  it('is an empty list, not an error, when nothing is open', () => {
    expect(eaPayload([]).open).toEqual([]);
    expect(eaPayload(null).open).toEqual([]);
  });
});

/**
 * Properties the TERMINAL-SIDE parser depends on.
 *
 * mt5/Ichialgo.mq5 reads this payload with about 120 lines of hand-written
 * string walking, because MQL5 has no JSON parser and a general one would
 * be more code to be wrong. That parser is compiled in MetaEditor and
 * cannot be run from here, so what can be checked is the other end of the
 * contract: that this feed keeps emitting the narrow JSON it was written
 * against. Each of these is a real way the EA would break while every
 * other test here stayed green.
 */
describe('the JSON an MQL5 parser has to cope with', () => {
  const body = JSON.stringify(eaPayload([row({ targets_hit: 2, break_even_at: 1796228126 })]));

  it('has no exponential notation, which a naive number scan would truncate', () => {
    expect(body).not.toMatch(/\d[eE][+-]?\d/);
  });

  it('keeps every price a plain decimal', () => {
    for (const m of body.matchAll(/"(entry|sl|beStop)":([^,}]+)/g)) {
      expect(m[2], m[1]).toMatch(/^-?\d+(\.\d+)?$/);
    }
  });

  it('never emits null, which MQL5 would read as the price 0.0', () => {
    expect(body).not.toContain('null');
  });

  /**
   * THE MATCHING RULE ITSELF.
   *
   * The parser finds a field by searching for the key WITH BOTH QUOTES and
   * then requiring a colon. That is what stops "be" matching the front of
   * "beStop" — the closing quote does not line up — and it is subtle
   * enough to be worth exercising rather than reasoning about. `lookup`
   * below is that rule and nothing else, run against the real feed.
   */
  const lookup = (src, key, from, end) => {
    const needle = `"${key}"`;
    const at = src.indexOf(needle, from);
    if (at < 0 || at >= end) return null;
    let i = at + needle.length;
    while (' \n\r\t'.includes(src[i])) i++;
    if (src[i] !== ':') return null;
    i++;
    while (' \n\r\t'.includes(src[i])) i++;
    return src.slice(i, end).match(/^("[^"]*"|\[[^\]]*\]|[^,}]+)/)?.[1] ?? null;
  };

  it('resolves every key to its own value, "be" and "beStop" included', () => {
    const [sig] = eaPayload([row({ targets_hit: 2, break_even_at: 1796228126 })]).open;
    const obj = JSON.stringify(sig);
    for (const [key, value] of Object.entries(sig)) {
      expect(lookup(obj, key, 0, obj.length), key).toBe(JSON.stringify(value));
    }
    // The one that would silently go wrong: "be" must not read beStop's price.
    expect(lookup(obj, 'be', 0, obj.length)).toBe('true');
    expect(lookup(obj, 'beStop', 0, obj.length)).toBe(String(sig.beStop));
  });

  it('is a flat array of flat objects, so a brace walk is enough', () => {
    for (const sig of eaPayload([row()]).open) {
      for (const [k, v] of Object.entries(sig)) {
        if (Array.isArray(v)) expect(v.every((n) => typeof n === 'number'), k).toBe(true);
        else expect(['string', 'number', 'boolean'], k).toContain(typeof v);
      }
    }
  });
});

describe('eaTokenOk', () => {
  const h = (t) => ({ authorization: `Bearer ${t}` });

  it('accepts any key on the list', () => {
    const env = { EA_TOKENS: 'alpha,beta , gamma' };
    expect(eaTokenOk(h('alpha'), env)).toBe(true);
    expect(eaTokenOk(h('beta'), env)).toBe(true);
    expect(eaTokenOk(h('gamma'), env)).toBe(true);
  });

  it('refuses one that is not', () => {
    expect(eaTokenOk(h('delta'), { EA_TOKENS: 'alpha,beta' })).toBe(false);
  });

  /** Revoking is editing one variable, not rotating everyone. */
  it('refuses a key once it is taken off the list', () => {
    expect(eaTokenOk(h('beta'), { EA_TOKENS: 'alpha,beta' })).toBe(true);
    expect(eaTokenOk(h('beta'), { EA_TOKENS: 'alpha' })).toBe(false);
  });

  it('is closed by default, so an unconfigured deployment serves nobody', () => {
    expect(eaTokenOk(h('alpha'), {})).toBe(false);
    expect(eaTokenOk(h('alpha'), { EA_TOKENS: '' })).toBe(false);
    expect(eaTokenOk(h('alpha'), { EA_TOKENS: ' , ' })).toBe(false);
  });

  it('refuses a request with no authorization header', () => {
    expect(eaTokenOk({}, { EA_TOKENS: 'alpha' })).toBe(false);
    expect(eaTokenOk({ authorization: '' }, { EA_TOKENS: 'alpha' })).toBe(false);
  });

  /**
   * A bare token with no 'Bearer ' prefix is accepted, the same as on the
   * scan and admin endpoints — bearerOf is shared and strips the prefix
   * when it is there. Pinned rather than changed: one endpoint parsing
   * authorization differently from the other two is a trap for whoever
   * reads the next one, and the token still has to match either way.
   */
  it('accepts a bare token, as the other endpoints do', () => {
    expect(eaTokenOk({ authorization: 'alpha' }, { EA_TOKENS: 'alpha' })).toBe(true);
  });

  it('does not accept an empty token against an empty list entry', () => {
    expect(eaTokenOk(h(''), { EA_TOKENS: 'alpha,,beta' })).toBe(false);
  });
});
