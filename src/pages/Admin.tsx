/**
 * Admin — close a trade the resolver could not, and make a results image.
 *
 * WHY A PAGE AND NOT A SCRIPT
 * ───────────────────────────
 * The resolver decides a trade from the candles it holds, and there are
 * cases it cannot: a gap the feed smoothed over, a position closed on the
 * broker for a reason the chart does not show. Left alone those sit at
 * 'open' for ever and, because the system allows one trade per pair, they
 * quietly stop that pair taking new signals. Settling them has to be
 * possible from a phone, which is where you are when you notice.
 *
 * THE TOKEN IS KEPT IN THE BROWSER, AND THAT IS THE WHOLE GATE
 * ────────────────────────────────────────────────────────────
 * ADMIN_TOKEN is a separate secret from SCANNER_TOKEN: that one lives in a
 * cron service and is handled by machines, this one is pasted into a browser
 * and stays there. Sharing one would mean rotating the cron to revoke a
 * browser.
 *
 * The page itself is not secret — it holds no data until a token is entered
 * and every read it makes is already public. The API is what is guarded, so
 * a stolen URL is worth nothing without the token.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useActiveSignals, type ActiveSignal } from '../hooks/useActiveSignals';
import { useSignalHistory } from '../hooks/useSignalHistory';
import { formatPrice } from '../lib/format';
import { formatAgo } from '../lib/time';
import { openPips, signedPips } from '../lib/pips';
import { useNow } from '../hooks/useNow';
import { SIZES, drawResults, loadLogo, type ImageFormat, type LogoArt } from '../lib/resultsImage';
import { buildPeriod, periodLabel, type Period } from '../lib/resultsPeriod';
import { ADMIN } from '../config/seo';
import { useSeo } from '../hooks/useSeo';
import { Simulator } from '../components/Simulator';
import { EntrySwitches } from '../components/EntrySwitches';
import { PushAdmin } from '../components/PushAdmin';
import { SessionBreakdown } from '../components/SessionBreakdown';
import { Backtest } from '../components/Backtest';
import { FreezeWindows } from '../components/FreezeWindows';

const TOKEN_KEY = 'ichialgo.adminToken';

/** localStorage throws in a private window; a gate that crashes is no gate. */
const readToken = (): string => {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
};
const writeToken = (v: string) => {
  try {
    if (v) localStorage.setItem(TOKEN_KEY, v);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore: the session still works, it just will not be remembered */
  }
};

/** Outcomes a person may record, in the order they are likely to want them. */
const RESULTS = ['profit', 'loss', 'tp1', 'tp2', 'tp3', 'be', 'sl', 'expired'] as const;
type ManualResult = (typeof RESULTS)[number];

/**
 * 'profit' needs saying in words. It is the case where TP1 sits 55 pips out,
 * price stalls at 35 and waiting for the level means handing the 35 back:
 * the trade is taken off at the price typed in and credited with what it
 * actually made. Every other outcome credits its own LEVEL, so the two must
 * not look interchangeable in a list.
 */
const RESULT_LABEL: Record<ManualResult, string> = {
  profit: 'Closed in profit — at my price',
  loss: 'Cut at a loss — at my price',
  tp1: 'TP1',
  tp2: 'TP2',
  tp3: 'TP3',
  be: 'BE',
  sl: 'SL',
  expired: 'EXPIRED',
};

/** The same outcomes named for the middle of a sentence. */
const RESULT_SHORT: Record<ManualResult, string> = {
  profit: 'the profit close',
  loss: 'the early close',
  tp1: 'TP1',
  tp2: 'TP2',
  tp3: 'TP3',
  be: 'BE',
  sl: 'SL',
  expired: 'EXPIRED',
};

export function Admin() {
  useSeo(ADMIN);
  const [token, setToken] = useState(readToken);
  const [draftToken, setDraftToken] = useState('');
  const { signals: open, configured, reload } = useActiveSignals();
  const history = useSignalHistory(1000);
  const now = useNow(30_000);

  const signedIn = token.length > 0;

  return (
    <main className="page admin">
      <div className="page-head">
        <div>
          <h1>Admin</h1>
          <p>Settle a trade the scanner could not, and make a results image.</p>
        </div>
        {signedIn && (
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              writeToken('');
              setToken('');
            }}
          >
            Forget token
          </button>
        )}
      </div>

      {!signedIn ? (
        <section className="panel admin-gate">
          <h2>Admin token</h2>
          <p className="muted">
            The value of <code>ADMIN_TOKEN</code> on the deployment. It is kept in this browser only and sent
            as a bearer token with each change.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const v = draftToken.trim();
              if (!v) return;
              writeToken(v);
              setToken(v);
              setDraftToken('');
            }}
          >
            <input
              type="password"
              value={draftToken}
              onChange={(e) => setDraftToken(e.target.value)}
              placeholder="paste the admin token"
              autoComplete="off"
              aria-label="Admin token"
            />
            <button type="submit" className="btn">
              Unlock
            </button>
          </form>
        </section>
      ) : (
        <>
          <OpenTrades
            token={token}
            open={open}
            configured={configured}
            now={now}
            onChanged={() => {
              reload();
              history.reload();
            }}
          />
          <EntrySwitches token={token} />
          <FreezeWindows token={token} />
          <PushAdmin token={token} />
          <Backtest token={token} />
          <SessionBreakdown signals={history.signals} />
          <ResultsImage signals={history.signals} />
          <Simulator signals={history.signals} />
        </>
      )}
    </main>
  );
}

// ── closing a trade ────────────────────────────────────────────────────────

function OpenTrades({
  token,
  open,
  configured,
  now,
  onChanged,
}: {
  token: string;
  open: ActiveSignal[] | null;
  configured: boolean;
  now: number;
  onChanged: () => void;
}) {
  if (!configured) {
    return (
      <section className="panel">
        <h2>Open trades</h2>
        <p className="muted">No database is attached, so there is nothing to settle.</p>
      </section>
    );
  }
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Open trades</h2>
        <span className="muted">{open === null ? 'loading…' : `${open.length} running`}</span>
      </div>
      {open !== null && open.length === 0 && (
        <p className="muted">Nothing is running. There is nothing here to close.</p>
      )}
      <div className="admin-trades">
        {(open ?? []).map((t) => (
          <CloseRow key={t.id} trade={t} token={token} now={now} onChanged={onChanged} />
        ))}
      </div>
    </section>
  );
}

function CloseRow({
  trade,
  token,
  now,
  onChanged,
}: {
  trade: ActiveSignal;
  token: string;
  now: number;
  onChanged: () => void;
}) {
  const hit = trade.targets_hit ?? 0;
  /**
   * Pre-filled, not decided for you.
   *
   * A trade that has banked targets can only be recorded as tp<n> — the exit
   * engine would report that whatever happened to the remainder — so the
   * server refuses anything else and the form starts there rather than
   * letting you pick a refusal.
   */
  const [result, setResult] = useState<ManualResult>(hit > 0 ? (`tp${hit}` as ManualResult) : 'sl');
  const [price, setPrice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  /**
   * Whether the group was told. Worth showing: the close succeeded either
   * way, and a notification that quietly failed would otherwise look
   * exactly like one that was never meant to be sent.
   */
  const [note, setNote] = useState<string | null>(null);

  const allowed = hit > 0
    ? RESULTS.filter((r) => r === 'profit' || r.startsWith('tp') || r === 'expired')
    : RESULTS;
  const needsPrice = result !== 'expired';

  /**
   * What the typed price is worth, shown as it is typed.
   *
   * The reason this form exists is to close at a pip figure rather than at a
   * level, so the pip figure is the thing being decided and it should not
   * have to be worked out in your head from a five-decimal price. Only shown
   * for the two discretionary closes, where the typed price is what gets
   * credited — for a target or a stop the stored level is credited and a
   * preview of the typed price would be quietly wrong.
   */
  const atOwnPrice = result === 'profit' || result === 'loss';
  const preview =
    atOwnPrice && Number.isFinite(Number(price)) && price !== ''
      ? openPips(trade.symbol, trade.direction === 'SHORT' ? 'SHORT' : 'LONG', trade.entry, Number(price))
      : null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          action: 'close',
          id: trade.id,
          result,
          ...(needsPrice ? { exitPrice: Number(price) } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.ok === false) {
        setError(body?.errorMessage || `Failed (HTTP ${res.status}).`);
        return;
      }
      const n = body?.notified;
      setNote(
        !n?.enabled
          ? 'Closed. No Telegram notifier is configured, so nothing was sent.'
          : n.sent > 0
            ? `Closed, and ${RESULT_SHORT[result]} was sent to Telegram.`
            : `Closed, but the Telegram message failed${n.errors?.length ? `: ${n.errors[0]}` : '.'}`,
      );
      setConfirming(false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="admin-trade">
      <div className="admin-trade-head">
        <strong>{trade.symbol}</strong>
        <span className={`tag ${trade.direction === 'LONG' ? 'pos' : 'neg'}`}>{trade.direction}</span>
        <span className="muted">{trade.entry_type === 'breakout' ? 'KUMO BREAK' : 'PULLBACK'}</span>
        <span className="muted admin-age">{formatAgo(trade.bar_time * 1000, now)}</span>
      </div>
      <div className="admin-trade-levels muted">
        <span>
          entry <span className="num">{formatPrice(trade.symbol, trade.entry)}</span>
        </span>
        <span>
          stop <span className="num">{formatPrice(trade.symbol, trade.stop_loss)}</span>
        </span>
        <span className={hit > 0 ? 'pos' : 'muted'}>
          {hit === 0 ? 'no target yet' : `TP${hit} banked · ${signedPips(trade.banked_pips)}`}
        </span>
      </div>

      <div className="admin-trade-form">
        <label>
          <span className="muted">Outcome</span>
          <select value={result} onChange={(e) => setResult(e.target.value as ManualResult)} disabled={busy}>
            {allowed.map((r) => (
              <option key={r} value={r}>
                {RESULT_LABEL[r]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="muted">
            Exit price
            {preview !== null && (
              <span className={preview > 0 ? 'pos' : preview < 0 ? 'neg' : 'muted'}>
                {' '}
                · {signedPips(preview)}
              </span>
            )}
          </span>
          <input
            type="number"
            step="any"
            inputMode="decimal"
            value={needsPrice ? price : ''}
            onChange={(e) => setPrice(e.target.value)}
            disabled={busy || !needsPrice}
            placeholder={needsPrice ? formatPrice(trade.symbol, trade.entry) : 'not recorded'}
          />
        </label>
        {!confirming ? (
          <button
            type="button"
            className="btn"
            disabled={busy || (needsPrice && !Number.isFinite(Number(price)))}
            onClick={() => setConfirming(true)}
          >
            Close trade
          </button>
        ) : (
          <div className="admin-confirm">
            {/* Closing is not reversible from here, so it asks once. */}
            <span className="muted">
              {result === 'profit'
                ? `Close in profit${preview === null ? '' : ` at ${signedPips(preview)}`}?`
                : result === 'loss'
                  ? `Cut it${preview === null ? '' : ` at ${signedPips(preview)}`}, before the stop?`
                  : `Record ${RESULT_LABEL[result]}?`}
            </span>
            <button type="button" className="btn" disabled={busy} onClick={submit}>
              {busy ? 'Closing…' : 'Yes, close'}
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        )}
      </div>
      {error && <p className="admin-error">{error}</p>}
      {note && <p className="admin-note-ok">{note}</p>}
    </div>
  );
}

// ── the results image ──────────────────────────────────────────────────────

function ResultsImage({ signals }: { signals: readonly import('../hooks/useSignalHistory').StoredSignal[] }) {
  const [period, setPeriod] = useState<Period>('day');
  const [symbol, setSymbol] = useState<string | null>(null);
  const [format, setFormat] = useState<ImageFormat>('portrait');
  /**
   * The day being reported on, as YYYY-MM-DD.
   *
   * A results image is usually made the morning after, so "today" is the
   * wrong default to be stuck with — the admin picks the day, and a week
   * is that day plus the six before it.
   */
  const [day, setDay] = useState(() => toInputDate(Date.now()));
  const canvas = useRef<HTMLCanvasElement>(null);

  const anchor = useMemo(() => fromInputDate(day), [day]);
  const pairs = useMemo(() => [...new Set(signals.map((s) => s.symbol))].sort(), [signals]);

  const spec = useMemo(() => {
    const built = buildPeriod(signals, { period, symbol, anchor });
    return {
      title: symbol ?? 'All pairs',
      period: periodLabel(period, anchor),
      kicker: period === 'day' ? 'DAILY RESULTS' : 'WEEKLY RESULTS',
      format,
      points: built.points,
      byPair: symbol === null ? built.byPair : [],
      totalPips: built.totalPips,
      trades: built.trades,
      wins: built.wins,
    };
  }, [signals, period, symbol, anchor, format]);

  /**
   * The brand mark is a PNG, so it cannot be drawn until it has decoded.
   * It is loaded once and kept; until it arrives the image draws with the
   * fallback mark rather than waiting, so the preview never sits blank.
   */
  const [logo, setLogo] = useState<LogoArt | null>(null);
  useEffect(() => {
    let live = true;
    loadLogo().then((art) => {
      if (live) setLogo(art);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (canvas.current) drawResults(canvas.current, spec, 2, logo);
  }, [spec, logo]);

  const download = useCallback(() => {
    const el = canvas.current;
    if (!el) return;
    el.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ichialgo-${period}-${day}-${(symbol ?? 'all').replace('/', '')}-${format}.png`;
      a.click();
      // Revoked on the next tick: Safari needs the click to have happened.
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }, 'image/png');
  }, [period, symbol, format, day]);

  const size = SIZES[format];

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Results image</h2>
        <span className="muted">
          {spec.trades} trade{spec.trades === 1 ? '' : 's'} closed · {signedPips(spec.totalPips)}
        </span>
      </div>

      <div className="admin-image-controls">
        <div className="seg">
          {(['day', 'week'] as const).map((p) => (
            <button key={p} type="button" className={period === p ? 'on' : ''} onClick={() => setPeriod(p)}>
              {p === 'day' ? 'Daily' : 'Weekly'}
            </button>
          ))}
        </div>

        <label>
          <span className="muted">{period === 'day' ? 'Day' : 'Week ending'}</span>
          <input
            type="date"
            value={day}
            max={toInputDate(Date.now())}
            onChange={(e) => e.target.value && setDay(e.target.value)}
          />
        </label>

        <label>
          <span className="muted">Pair</span>
          <select value={symbol ?? ''} onChange={(e) => setSymbol(e.target.value || null)}>
            <option value="">All pairs</option>
            {pairs.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="muted">Format</span>
          <select value={format} onChange={(e) => setFormat(e.target.value as ImageFormat)}>
            {(Object.keys(SIZES) as ImageFormat[]).map((f) => (
              <option key={f} value={f}>
                {SIZES[f].label} · {SIZES[f].w}×{SIZES[f].h}
              </option>
            ))}
          </select>
        </label>

        <button type="button" className="btn" onClick={download}>
          Download PNG
        </button>
      </div>

      {/* Drawn at 2x and shown at CSS width, so the download is sharp. */}
      <canvas
        ref={canvas}
        className="admin-canvas"
        style={{ aspectRatio: `${size.w} / ${size.h}`, maxWidth: format === 'story' ? 300 : 420 }}
      />

      <p className="muted admin-note">
        Totals are in pips across every pair. A USD/JPY pip and a EUR/USD pip are not the same amount of
        money, so the combined figure adds unlike things — the per-pair split underneath it is where the
        parts stay visible.
      </p>
    </section>
  );
}

/** YYYY-MM-DD in local time, which is what <input type="date"> speaks. */
function toInputDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Back to a local-noon timestamp — noon, so no time zone can shift the day. */
function fromInputDate(value: string): number {
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return Date.now();
  return new Date(y, m - 1, d, 12, 0, 0).getTime();
}
