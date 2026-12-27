/**
 * Market scanner — live prices, and where each pair sits against its Kijun.
 *
 * TWO COMPUTATIONS LIVE ON THIS PAGE, AND THE STRIP MUST NOT MIX THEM
 * ───────────────────────────────────────────────────────────────────
 * The tables below are computed IN THE BROWSER from the candles the charts
 * already hold, on whatever timeframe the selector says. The system that
 * actually trades runs on the server, on 30M, and its positions and signals
 * live in Postgres.
 *
 * The metric strip used to report the browser's numbers under the labels
 * "In a trade" and "Signals today". That read as "you hold three positions"
 * when the system held none — the strip was describing a simulation of a
 * different timeframe, with no trade-from cutoff, stored nowhere, while the
 * header card two inches away read the database and said zero.
 *
 * So anything the strip states as FACT about the system now comes from the
 * database, through the same hook the header card uses. The one browser-side
 * number left is explicitly labelled as a live view of the selected
 * timeframe, because nothing stores a part-formed setup.
 */
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BrokerWidget } from '../components/BrokerWidget';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { PushToggle } from '../components/PushToggle';
import { FreezeNotice } from '../components/FreezeNotice';
import { ForexTable } from '../components/ForexTable';
import { MarketStatus } from '../components/MarketStatus';
import { MetricCard } from '../components/MetricCard';
import { SignalTable } from '../components/SignalTable';
import { TimeframeSelector } from '../components/TimeframeSelector';
import { DEFAULT_TIMEFRAME, isTimeframe, type Timeframe } from '../config/timeframes';
import { useLastScanAt, useSignals, useSignalSummary, useStrategyStatus } from '../hooks/useSignals';
import { useActiveSignals } from '../hooks/useActiveSignals';
import { STRATEGY_CONFIG } from '../config/strategy';
import { useNow } from '../hooks/useNow';
import { formatAgo, formatClock } from '../lib/time';
import { useMarketStore } from '../state/marketStore';
import { HOME } from '../config/seo';
import { useSeo } from '../hooks/useSeo';

export function Dashboard() {
  useSeo(HOME);
  const [params, setParams] = useSearchParams();
  const tfParam = params.get('tf');
  const timeframe: Timeframe = isTimeframe(tfParam) ? tfParam : DEFAULT_TIMEFRAME;
  const setTimeframe = (tf: Timeframe) => setParams({ tf }, { replace: true });

  const symbols = useMarketStore((s) => s.symbols);
  const quoteCount = useMarketStore((s) => Object.keys(s.quotes).length);
  const lastUpdate = useMarketStore((s) => s.lastUpdate);
  const lastContact = useMarketStore((s) => s.lastContact);
  const mode = useMarketStore((s) => s.mode);
  const provider = useMarketStore((s) => s.provider.label);
  const signals = useSignals();
  const summary = useSignalSummary();
  const strategyStatus = useStrategyStatus();
  const lastScanAt = useLastScanAt();
  /**
   * The system's own state: the same source as the header card, the history
   * page and the Telegram messages. One number per question, site-wide.
   */
  const { signals: openTrades, configured: dbConfigured, recordedToday, freezes } = useActiveSignals();
  const [side, setSide] = useState<'all' | 'LONG' | 'SHORT'>('all');
  const now = useNow();

  /**
   * Only a direction filter now, and there is a reason there is nothing else.
   *
   * This panel used to carry an "Ichimoku confluent only" toggle, because the
   * old strategy showed every touch and scored it afterwards. The score is
   * now the gate: a setup that does not reach it produces no signal at all,
   * so a filter for "the confluent ones" would always match everything and
   * tell the reader it had done something.
   */
  const shown = useMemo(() => (side === 'all' ? signals : signals.filter((s) => s.direction === side)), [signals, side]);
  const longs = useMemo(() => signals.filter((s) => s.direction === 'LONG').length, [signals]);

  const modeLabel = mode === 'stream' ? 'Streaming' : mode === 'poll' ? 'Polling' : 'Connecting';
  /**
   * Names the SELECTED timeframe, and is only used on the one card that is
   * genuinely computed here. The traded timeframe is a different thing and
   * is stated separately, below.
   */
  const previewHint =
    strategyStatus === 'READY'
      ? `Live view of ${timeframe} — not the traded record`
      : strategyStatus === 'ERROR'
        ? 'Strategy has no candles'
        : 'Loading candles…';
  /**
   * Em-dash, not 0, until the first poll lands or when no database is
   * attached. Showing zero for "don't know" is how the strip misled in the
   * first place.
   */
  const fromDb = (v: number | null): string | number => (!dbConfigured || v === null ? '—' : v);
  const dbHint = dbConfigured ? `Recorded on ${STRATEGY_CONFIG.scanTimeframe} by the scanner` : 'No database attached';

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>Market scanner</h1>
          <p>Live prices for the major pairs. Select a pair to open its chart.</p>
        </div>
        <div className="page-head-aside">
          <TimeframeSelector value={timeframe} onChange={setTimeframe} label="Scanner timeframe" />
          <span className="field-hint">Scanner timeframe, used for charts</span>
        </div>
      </div>

      <ConnectionBanner />

      {/* Says the scanner is standing aside for the news, so a quiet
          period is not mistaken for a broken one. */}
      <FreezeNotice freezes={freezes} />

      {/* Under the banner, above the numbers: it is an offer, not a control
          people need to find twice. Renders nothing at all on a browser that
          cannot do push or a deployment with no keys. */}
      <PushToggle />

      <section className="metric-strip" aria-label="Scanner overview">
        <MetricCard label="Markets" value={symbols.length} hint={`${quoteCount} priced by ${provider}`} />
        {/*
          The one browser-side number, and the only one that has to be:
          nothing stores a part-formed setup, because a setup that never
          completes is not an event the history should carry. Renamed from
          "Setups pending", which read like a second strategy rather than
          the one system's two-stage entries mid-formation.
        */}
        <MetricCard
          label="Waiting on confirmation"
          value={summary.active}
          hint={previewHint}
          accent={summary.active > 0}
        />
        <MetricCard
          label="In a trade"
          value={fromDb(openTrades === null ? null : openTrades.length)}
          hint={dbConfigured ? 'One trade per pair — silent until it resolves' : dbHint}
        />
        <MetricCard label="Signals today" value={fromDb(recordedToday)} hint={dbHint} />
        <MetricCard label="Connection" value={<MarketStatus />} hint={`${modeLabel}, synced ${formatAgo(lastContact, now)}`} />
        <MetricCard
          label="Last market update"
          value={formatAgo(lastUpdate, now)}
          hint={lastUpdate ? `Last updated: ${formatClock(lastUpdate)}` : 'Waiting for first price'}
          accent={lastUpdate !== null && now - lastUpdate < 10_000}
        />
      </section>

      <div className="market-row">
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Forex market</h2>
            <span className="panel-sub">Last updated: {formatAgo(lastContact, now)}</span>
          </div>
          <ForexTable timeframe={timeframe} />
        </section>
        <BrokerWidget />
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2 className="panel-title">Ichimoku signals</h2>
            <span className="panel-sub">
              Two entries, from OANDA's guide: a <strong>Kumo breakout</strong> when price leaves the cloud on the{' '}
              {timeframe} chart and the cloud ahead turns with it, and a <strong>Tenkan/Kijun pullback</strong> when
              price already clear of the cloud comes back to the lines and closes through Kijun. Chikou validates
              both. The cloud decides the direction; one signal per setup, not per bar.
            </span>
          </div>
          <div className="page-head-aside">
            <div className="chip-row">
              {(['all', 'LONG', 'SHORT'] as const).map((v) => (
                <label key={v} className={`chip${side === v ? ' on' : ''}`}>
                  <input type="radio" name="side" checked={side === v} onChange={() => setSide(v)} />
                  {v === 'all' ? 'both' : v.toLowerCase()}
                </label>
              ))}
            </div>
            <span className="panel-sub">
              {longs} long · {signals.length - longs} short · scanned {formatAgo(lastScanAt, now)}
            </span>
          </div>
        </div>
        <SignalTable
          signals={shown}
          limit={25}
          emptyHint={
            side !== 'all' && signals.length > 0
              ? `None of the ${signals.length} signals are ${side.toLowerCase()}s. Switch to both to see them.`
              : strategyStatus === 'READY'
                ? `Watching ${symbols.length} pairs on ${timeframe}. No breakout or pullback has completed yet.`
                : previewHint
          }
        />
      </section>
    </main>
  );
}
