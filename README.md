# Ichialgo — Forex terminal

**Live Forex market data, charts, three pure-Ichimoku strategies and a position-size calculator.**

> **The strategy runs in the browser.** A signal is a pure function of the candles on screen, so
> what the chart shows and what the engine decided cannot disagree — and the server-side scanner
> that records history runs the *same compiled module*. [§4](#4-strategy) covers the rules, what
> they measure, and why three earlier strategies were removed.

| Stack | |
|---|---|
| UI | React 19 + TypeScript, React Router 7 |
| Charts | TradingView Lightweight Charts v5 (open-source charting library) |
| Build | Vite 8 |
| Server | `server/api.mjs` read-only market-data proxy (used by dev, preview and `npm start`), with Twelve Data multi-key failover |
| Strategy | One: the Ichimoku system from OANDA's published guide — a Kumo breakout and a Tenkan/Kijun pullback, Chikou validating both, stops on Kijun and the cloud edge. No EMA, no ATR, no other indicator; a test fails the build if one appears. See [§4](#4-strategies) |
| Tests | Vitest — 425 across the strategy, the backtest, indicators, the proxy, the key pool, the response cache, the Yahoo candle route, the scanner, the database and the calculator |
| Data | Twelve Data, behind a provider interface |

---

## 1. Quick start

```bash
npm install
cp .env.example .env      # fill in ONE provider (see below)
npm run dev               # http://localhost:5173
npm test                  # calculator unit tests
npm run build             # typecheck + production bundle
npm start                 # production server: dist/ + proxy on http://127.0.0.1:8080
```

### Twelve Data keys

Twelve Data is the only provider. It is the one free forex source that serves intraday OHLC
candles **to a server, from any country, without a broker account** — OANDA is licensed per
country, Finnhub puts forex candles behind a paid plan, and Yahoo's unofficial endpoint blocks
datacenter IPs, so none of them work from a cloud host.

```
TWELVEDATA_API_KEY_1=key_from_account_1
TWELVEDATA_API_KEY_2=key_from_account_2
TWELVEDATA_API_KEY_3=key_from_account_3
TWELVEDATA_API_KEY_4=key_from_account_4
TWELVEDATA_API_KEY_5=key_from_account_5
```

One key per Twelve Data account; the numbering is the **failover order**. `TWELVEDATA_API_KEYS`
(comma-separated) and a single `TWELVEDATA_API_KEY` also work and can be mixed — see
`server/twelveDataKeyPool.mjs`.

#### Visitors cannot spend the scanner's keys

```mermaid
flowchart LR
    K1["first keys<br/>(4 of 7)"] --> Scan["scanner<br/>signals, Telegram, EA"]
    K2["last keys<br/>(3 of 7)"] --> Web["website"]
    Web --> CDN["one shared copy<br/>quotes 55 s, candles 115 s"] --> V["every visitor"]
    Scan --> Snap[("price_snapshots<br/>every 5 min")]
    Snap -. "when the website's keys are spent" .-> Web
```

The split is `websiteKeys()` in `server/twelveDataKeyPool.mjs`; `TWELVEDATA_WEBSITE_KEYS` sets how
many the website gets. The CDN copy is per region, so visitors on two continents cost two copies.
With its keys spent the site shows the last scan's prices (`server/priceBackup.mjs`) under a notice
that says how old they are. That covers prices and the 30M and 1H charts, not 4H and 1D.

#### The budget, and what more keys buy you

Free Basic is **8 credits/min and 800 credits/day PER KEY**, and `/quote` costs **1 credit per
symbol** — so a 7-pair refresh spends 7 credits. Chart candles come out of the same budget.

| Keys | Credits/min | Credits/day | Warm-up | Runtime/day at 60s polling |
|---|---|---|---|---|
| 1 | 8 | 800 | several minutes | ~1 h |
| 3 | 24 | 2400 | ~46 s | ~2.9 h |
| 5 | 40 | 4000 | ~46 s | **~4.8 h** |

Past ~3 keys the per-minute limit stops being the constraint and the **daily cap** becomes it.
More keys buy runtime, not speed. To trade speed for runtime, change one number:

| `VITE_TWELVEDATA_POLL_MS` | Credits/hour | 5 keys (4000/day) |
|---|---|---|
| `30000` (30 s) | ~1680 | ~2.4 h |
| `60000` (1 min, default) | ~840 | ~4.8 h |
| `120000` (2 min) | ~420 | ~9.5 h |
| `300000` (5 min) | ~168 | ~24 h |

(Quotes are 7 credits per refresh; candles cost roughly the same again.)

Check the pool any time at **`/api/td-rest/_status`** — key count, credits used today and each
key's state, with the keys masked to their last 4 characters.

> **Restart `npm run dev` after editing `.env`.** The keys have no `VITE_` prefix, so they stay in
> the Node proxy and are never bundled into browser code.

#### Background tabs do not spend credits

Polling suspends while the tab is hidden and takes one fresh reading when it comes back.

This matters more than it sounds. Seven pairs at the default 60-second interval spend ~420
credits an hour, so a single forgotten background tab exhausts a 4,000-credit daily budget in
under ten hours — and then every chart in the app fails on an exhausted key. The failure has no error of its own; it surfaces days later as "the data stopped working".

Streaming is deliberately left running: a websocket the provider is already pushing to costs
nothing per message, and tearing it down on every tab switch would trade a real reconnect for
an imaginary saving.

#### Repeat requests do not spend credits either

The proxy keeps successful responses in memory and serves repeats from there
(`server/responseCache.mjs`). A second tab, a reload, or two users on the same deployment asking
for the same quote in the same minute cost **one** credit between them, not one each.

| Shape | Default TTL | Env var | Why |
|---|---|---|---|
| `/quote` | 55 s | `TWELVEDATA_QUOTE_CACHE_MS` | prices move constantly |
| `/time_series` | 115 s | `TWELVEDATA_SERIES_CACHE_MS` | the newest bar is still forming, and the chart draws it |

Set either to `0` to disable that half — useful for ten minutes of debugging, expensive to leave
off. Every response carries `X-TD-Cache: HIT|MISS`, so a credit question can be answered by
looking in devtools rather than guessing, and `/api/td-rest/_status` reports `cache.hits`,
`cache.misses` and `cache.entries`.

Two callers arriving together are the case a TTL alone does **not** cover: aligned pollers all
miss an empty cache in the same millisecond, so a plain TTL would let N tabs each start their own
upstream request. The cache therefore also does **single-flight** — the second caller joins the
request already in the air instead of starting a new one.

```mermaid
flowchart TD
    Req["GET /api/td-rest/quote?symbol=EUR/USD"] --> Guard{"validateTdRequest<br/>currency pair? ≤12 symbols?<br/>known interval? outputsize ≤5000?"}
    Guard -- no --> R400["400 — zero credits spent"]
    Guard -- yes --> Fresh{"cached and still<br/>inside its TTL?"}
    Fresh -- yes --> HIT["X-TD-Cache: HIT<br/>0 credits"]
    Fresh -- no --> Flight{"same key already<br/>in the air?"}
    Flight -- yes --> Join["await that promise<br/>0 credits"]
    Flight -- no --> Pool["key pool → fetch upstream<br/>N credits"]
    Pool --> Ok{"HTTP ok AND<br/>body not an error?"}
    Ok -- yes --> Store["store for the TTL"] --> MISS["X-TD-Cache: MISS"]
    Ok -- no --> MISS
```

Errors are deliberately **not** cached. Caching one would turn a single bad minute into a whole
TTL of bad minutes, and an error is exactly what a caller should be free to retry.

That cache lives in one process, so on Vercel it is per warm instance. The CDN copy above is what
covers the rest, and it only gets what is left of a response's life, so the two never add up.

### Chart candles come from Yahoo, for free

A `/time_series` call costs a Twelve Data credit. Yahoo's chart endpoint costs
nothing and needs no account, so candles are taken from there first:

```mermaid
flowchart TD
    Ask["getCandles(EUR/USD, 1H, 300)"] --> B{"breaker open?"}
    B -- yes --> TD["Twelve Data /time_series<br/>1 credit"]
    B -- no --> Y["/api/yahoo-chart<br/>0 credits"]
    Y -- ok --> Done["candles"]
    Y -- "refused / no data" --> Rec["record the failure"] --> TD
    TD --> Done
```

**Quotes stay on Twelve Data.** Yahoo was removed from this project once
already, for a real reason: the chart endpoint is unofficial and answers 429
to datacenter IPs, which is what a Vercel function is. Seven pairs polled
every 60 seconds forever from a serverless IP is exactly the traffic that
earns that refusal. Candles are a different shape of request — one per pair
per timeframe when a chart is opened, behind a 15-minute server cache — so
Yahoo is used as a **saving with a fallback, never as a dependency**.

The circuit breaker is what keeps a refusal cheap. Without it every chart
would pay a doomed round trip before falling back:

| What happened | What the breaker does |
|---|---|
| 429 (the datacenter-IP block) | park Yahoo for 30 min — it does not clear in a minute |
| any other failure, 1st or 2nd | nothing; one bad response is just one bad response |
| 3 failures in a row | park Yahoo for 5 min |
| a success | reset the count |

While parked, candles go straight to Twelve Data with no wasted request.

| Setting | Default | What it does |
|---|---|---|
| `VITE_YAHOO_CANDLES` | on | `0` goes back to Twelve Data for candles |
| `YAHOO_CACHE_MS` | `900000` | how long the proxy may reuse a Yahoo response |

Responses carry `X-Yahoo-Cache: HIT|MISS`, and `/api/td-rest/_status` reports
`yahooCache`. To see which source actually drew a chart, watch the network
tab: `/api/yahoo-chart` is free, `/api/td-rest/time_series` is a credit.

4H is the one timeframe Yahoo has no interval for, so it is **resampled from
1h bars** — exact, not approximate: four 1h bars tile a 4h bar perfectly.
They are bucketed on absolute UTC time (00:00, 04:00, 08:00…), which is not
necessarily where Twelve Data puts its own 4H bars, so a fallback refetches
the whole series rather than splicing two sources together.

### Security: the proxy is read-only
`server/api.mjs` forwards only an allowlist of **GET** endpoints (`quote`, `time_series`, and the
local `_status` report). Everything else gets `403`/`405`, and any non-GET method gets `405`.
Keeping it read-only and explicit means a bug here cannot turn the proxy into a general-purpose
relay, and your API keys never leave the server.
`npm start` binds to `127.0.0.1`. Don't expose it publicly without authentication in front.

Before any credit is committed, `server/tdValidate.mjs` also checks that the request is one we are
willing to **pay** for:

- the symbol is a currency pair — two ISO-4217 codes separated by `/` (a shape check, not a
  hard-coded list, so adding a pair to `src/config/pairs.ts` cannot silently break the proxy);
- at most 12 symbols per batch, because `/quote` charges per symbol;
- the interval is one Twelve Data actually supports;
- `outputsize` is a number and at most 5000.

A request that fails any of these gets `400` and costs **nothing**. Without this, anyone who found
the deployment could use it as their own free Twelve Data key — on your daily budget. The path
forwarded upstream is rebuilt from the validated parameters rather than patched, so nothing
unreviewed rides along.

### Why not TradingView for data?
TradingView does not offer a public market-data API for this. We use their **open-source chart library**
for rendering and a real Forex provider for data.

---

## 2. Architecture

```mermaid
flowchart TD
    subgraph Browser
      UI["UI components<br/>(pages + components)"]
      Hooks["Hooks<br/>useMarketStore / useCandles / useNow"]
      Store["Market Data State<br/>state/marketStore.ts"]
      Svc["MarketDataService<br/>streaming · polling · staleness · errors · candle cache"]
      IF{{"MarketDataProvider interface"}}
      RT["YahooCandleRouter<br/>candles: Yahoo first, Twelve Data on refusal"]
      TD["TwelveDataProvider"]
    end
    Proxy["server/api.mjs (read-only GET allowlist)<br/>injects the API key · caches · validates"]
    Pool["twelveDataKeyPool.mjs<br/>failover across N API keys"]
    TDAPI[("Twelve Data<br/>quotes + fallback candles")]
    YAPI[("Yahoo Finance<br/>candles, 0 credits")]

    UI --> Hooks --> Store
    Svc -- "setState()" --> Store
    Hooks -- "getCandles()" --> Svc
    Svc --> IF
    IF --> RT
    RT -- "quotes, and candles on fallback" --> TD
    RT -- "/api/yahoo-chart" --> Proxy
    TD -- "/api/td-rest" --> Proxy
    Proxy --> Pool
    Proxy --> TDAPI
    Proxy --> YAPI
```

Rules enforced by the structure:

- UI **never** imports a provider. It reads `marketStore` and calls `marketDataService`.
- Provider-specific code lives only in `services/marketData/providers/`.
- The factory `providers/index.ts` is the only file that knows concrete providers.

### Folder map

```
src/
  config/        pairs.ts (add pairs here), timeframes.ts, app.ts,
                 ichimokuStrategy.ts (the rules), strategy.ts (scan scheduling)
  services/marketData/
    types.ts                 provider contract, Quote, Candle, ProviderError
    http.ts                  fetch + timeout + HTTP→error mapping
    MarketDataService.ts     orchestration (the heart of the data layer)
    providers/               TwelveDataProvider, creditBudget, factory
    providers/yahooCandles   free candles: symbol/range mapping, 4H resampling
    providers/YahooCandleRouter  Yahoo first, Twelve Data on refusal (+breaker)
    index.ts                 singleton + public exports
  services/strategy/
    ichimokuSystem.ts        THE strategy: both entries, one pass, one state
                             machine per pair — breakout and pullback cannot stack
    ichimokuBars.ts          the Ichimoku picture at one bar, so both entries
                             cannot disagree about what a bar looked like
    cloudZones.ts            OANDA's future support/resistance zones (no signals)
    signalTicket.ts          the ticket: structural stop in, rounded levels out
    tradePlan.ts             rounds the detector's levels and sizes the position
    StrategyEngine.ts        scans pairs on bar boundaries (no live-quote path:
                             both entries need a CLOSE, which a tick cannot give)
    chartMarkers.ts          signals → arrows, so the chart stays strategy-free
    backtest.ts              walk-forward replay: exits, pips, metrics, intervals
    serverEntry.ts           what esbuild bundles for the scanner — one implementation
    ichimokuSystem.test.ts   the RULES, condition by condition, vs the article
    realData.test.ts         breadth + integration over 25,000 real bars
  state/signalStore.ts       the signal log (useSyncExternalStore)
  state/marketStore.ts       immutable external store (useSyncExternalStore)
  state/accountStore.ts      balance + risk %, persisted; shared by plans and calculator
  hooks/                     useMarketData, useCandles, useChartIndicators, useNow
  lib/indicators/            ichimoku only — the EMA, ATR and swing-structure
                             modules went with the strategy that used them
  lib/                       positionSize (+tests), pips, format, time, locale
  hooks/useSignals.ts        strategy hooks: engine, log, per-pair level, ticket
  components/                Navbar, MetricCard, ForexTable, ForexRow, MarketStatus,
                             SignalTable, SignalBadge, ScoreTag, TradePlanCard, IchimokuPanel,
                             PriceChange, PairDetails, CandlestickChart, TimeframeSelector,
                             EmptyState, Calculator, ConnectionBanner, KumoMark
  components/chart/          kumoPrimitive (the Kumo fill)
  pages/                     Dashboard, PairPage, History (the signals page),
                             CalculatorPage
db/migrations/               0001 the signals table, 0002 retires the EMA columns,
                             0003 stores each signal's own checks as jsonb,
                             0004 adds entry_type and keeps retired rows separate
fixtures/market/             real OANDA candles, for validating the strategy against
server/
  api.mjs                    read-only GET allowlist + Twelve Data key failover
  tdValidate.mjs             request guard: currency pairs only, batch + outputsize caps
  yahoo.mjs                  Yahoo chart allowlist (free candles, no account)
  responseCache.mjs          TTL cache + single-flight, so repeats cost no credits
  twelveDataKeyPool.mjs      multi-key credit pool (+ tests next to it)
  index.mjs                  production server (dist/ + the same proxy)
api/                         Vercel entry points wrapping server/api.mjs
```

---

## 3. How live data flows

```mermaid
sequenceDiagram
    participant App
    participant Svc as MarketDataService
    participant P as Provider
    participant S as marketStore
    participant UI as ForexRow (×7)

    App->>Svc: start()
    Svc->>S: status = LOADING
    Svc->>P: assertConfigured()
    alt missing / rejected credentials
        P-->>Svc: ProviderError(config | auth)
        Svc->>S: status = ERROR (halt until Reconnect)
    end
    Svc->>P: getQuotes(7 pairs)  (initial snapshot)
    P-->>Svc: { quotes, failed }
    Svc->>S: quotes, status = ONLINE
    S-->>UI: each row re-renders only for its own symbol
    else polling (Twelve Data)
        loop every pollIntervalMs
            Svc->>P: getQuotes()
        end
    end
```

### Connection state machine

```mermaid
stateDiagram-v2
    [*] --> LOADING
    LOADING --> ONLINE: first quotes
    LOADING --> ERROR: config / auth error
    LOADING --> ERROR: no data and nothing cached
    ONLINE --> OFFLINE: no contact for 12s (stream)\nor 2×poll+10s (polling)
    ONLINE --> OFFLINE: network / provider error
    OFFLINE --> ONLINE: data resumes (auto retry 5s → 60s backoff)
    ONLINE --> ERROR: token revoked (auth)
    ERROR --> LOADING: user clicks Reconnect
```

**Stale data is never shown as live.** When status is not `ONLINE`, rows are dimmed and tagged
`STALE`, the header shows `● MARKET DATA OFFLINE`, and a banner explains why.
Weekend closures are different: the connection stays `ONLINE` and rows show `CLOSED`.

### Error handling matrix

| Error kind | Example | What the service does | What the user sees |
|---|---|---|---|
| `config` | proxy not running, bad account id | halt | red banner + fix instructions + Reconnect |
| `auth` | 401/403 | halt | "Twelve Data rejected the API key…" |
| `rate_limit` | 429 / Twelve Data credits | wait `Retry-After` (default 60s) | banner with countdown; OFFLINE if data ages out |
| `network` | timeout, stream stalled | exponential backoff 5s→60s, stream re-open 15s→5min | OFFLINE + STALE rows |
| `invalid_symbol` | pair not offered | drop that pair only | row tagged UNAVAILABLE |
| `no_data` | empty response | retry | ERROR/OFFLINE banner |

### Streaming (not used today)

`MarketDataService` can drive a push stream and fall back to polling when it dies, but Twelve
Data's WebSocket needs a Pro plan, so `capabilities.streaming` is `false` and the app polls.
The plumbing is kept because adding streaming later means implementing `subscribe()` on the
provider and nothing else.

### Candles

`useCandles(symbol, timeframe)` loads 300 candles, refreshes every `candleRefreshMs`
(≥120s on Twelve Data), and patches the **forming** candle's high/low/close with live ticks.
It never creates bars. `CandlestickChart` calls `series.update()` for small changes (keeps the user's zoom)
and `setData()` when the pair or timeframe changes.

**24H change**
Twelve Data's own `percent_change`, measured against the previous daily close — the column header
tooltip says so. There is no bid/ask on the REST quote, so those columns show `—`.

---

## 4. Strategies

**One strategy: the Ichimoku system from OANDA's published guide.** Not three,
and that correction is the whole history of this section. The article —
*Ichimoku Cloud trading guide: key strategies* — names four approaches, and an
earlier version of this code made each a selectable strategy so they could be
scored against each other. That misread the source. The article presents them
as parts of one method that **work together**, not as rivals, so splitting
them measured the components against each other instead of running the thing
it describes. There is now one detector, two entries, and no selector.

No moving average, no ATR, no RSI, no other indicator anywhere in it — a test
reads every strategy file, strips the comments and fails the build if `ema` or
`atr` appears in any of them.

It runs **in the browser**, off the candles the charts already hold. An
earlier design had a server-side scanner writing its opinion to Postgres while
the page computed another, and the two could disagree with nothing saying
which was right. The scanner that writes `/history` now runs the *same
compiled module* (`src/services/strategy/serverEntry.ts`).

```mermaid
flowchart TD
    C["candles the chart already has<br/>(no extra request)"] --> HOLD{"is a trade<br/>already running<br/>on this pair?"}
    HOLD -- "yes, and this bar<br/>did not reach its<br/>stop or target" --> Q["silent: no arming,<br/>no signal"]
    HOLD -- "no, or it just resolved" --> I["Ichimoku: Tenkan, Kijun, Kumo,<br/>Chikou, the cloud 26 ahead"]
    I --> K{"where did<br/>the close land?"}
    K -- "inside the Kumo" --> W["no trade: no trend to join"]
    K -- "crossed out of it<br/>this bar" --> ARM["arm a BREAKOUT<br/>(waiting for the span twist)"]
    K -- "already clear of it" --> TCH{"bar touched<br/>Tenkan or Kijun?"}
    TCH -- yes --> ARM2["arm a PULLBACK<br/>(waiting for a close through Kijun)"]
    ARM --> TW{"Span A crosses B<br/>in the trade's direction?"}
    TW -- "within 52 bars" --> CH1{"Chikou clear of the<br/>close 26 bars back?"}
    TW -- "never" --> EXP["setup expires"]
    CH1 -- yes --> SB["BREAKOUT signal<br/>stop beyond the FAR cloud edge"]
    ARM2 --> CL{"close through Kijun<br/>on a candle of the<br/>trade's colour?"}
    CL -- "within 26 bars" --> CH2{"Chikou clear?"}
    CL -- "never" --> EXP
    CH2 -- yes --> SP["PULLBACK signal<br/>stop just beyond Kijun"]
    SB --> T["ticket: entry at the close,<br/>target 2× the risk"]
    SP --> T
    T --> HOLD
```

### What decides what

| | |
|---|---|
| **Direction** | the Kumo. Above the cloud is a long, below is a short — never the side price approached a line from |
| **Entry A** | price breaks out of the cloud, then the cloud 26 ahead twists to agree |
| **Entry B** | price already clear of the cloud pulls back to a line, then closes back through Kijun |
| **Filter on both** | Chikou against the close 26 bars back |
| **Stop** | the structure the entry is based on: Kijun, or the far cloud edge |
| **Targets** | three, at 1× / 2× / 3× the risk, a third of the position at each — **ours**, the article names none |
| **Break-even** | +10 pips moves the stop to +1 pip — **ours**, and the biggest single lever on the result |
| **Then silence** | one trade per pair: no further signal here until that trade's stop or target |

### One trade per pair, and why it lives in the detector

A signal is an instruction to open a trade. While that trade is running,
another signal on the same pair is not a second opportunity — it is the same
money, already committed. So the pair goes **silent** from the bar a signal
fires until price touches its stop or its target: no arming, no confirming,
no signal.

**This was a real bug, not a refinement.** The backtest enforced it and the
live scanner did not. The scanner wrote every signal in its lookback window
as a separate open trade, so one pair could be holding eight at once in the
stored history while the backtest reported one. Two systems, two answers, and
nothing in the code saying which was the strategy — the exact failure this
project already had scar tissue about from the days when the page computed
one thing and the server another.

It now lives inside `analyseIchimoku`, so every caller inherits it: the
browser engine, the backtest, and the scanner that writes the database all
run that same function. `backtest()` still counts `skippedWhileOpen` and the
page still shows the column, but it is now a **cross-check** rather than a
mechanism — it should read zero, and a non-zero value means the detector and
the harness have drifted apart.

What it costs is signal volume, and a great deal of it: the raw rules
produced 3646 signals across the five pairs and only 430 of them were ones
the account could have acted on. **The other 88% were never tradeable**, and
every published figure that counted them was describing a strategy nobody
could run.

Two consequences worth knowing:

- **No setting is a filter any more.** Every rule that changes *which*
  signals fire also changes *when* the pair is occupied, and an occupied pair
  is silent. Tightening the confirmation window to one bar removes four
  signals and adds eight. The tests assert that both happen rather than
  pretending a direction.
- **`accept` in the backtest is now post-hoc.** It was built to measure a
  proposed entry rule by freeing the position when it rejected a signal;
  occupancy is decided in the detector now, so rejecting one removes a row
  and frees nothing. Measuring a proposed rule means `config`, which re-runs
  the detector. The field is documented as a subsetting tool and the tests
  pin that it can only ever remove.

### Three take-profits and one stop

A signal drops **three** take-profits at 1×, 2× and 3× the risk, and closes
a third of the position at each. The stop stays single.

The reason is what usually happens to a trend entry: it goes your way and
then comes back. With one far target that is a full loss; with three the
first one has already banked a third of the position. So **TP1 makes the
trade a winner** — money came out of the market — and the remaining two
thirds stopping later does not undo it. The history records how FAR a trade
got (`tp1`, `tp2`, `tp3`) rather than a bare win or loss, because none of
those three words describes "banked a third, stopped the rest".

### Two risk rules that cost signals and buy nothing measurable

Both came from watching the thing run, not from a sweep, and both are
properties of the DETECTOR — so the browser, the backtest and the scanner
refuse the same signals rather than three implementations agreeing by luck.

**`minStopPips: 10`.** A 4-pip stop is not a tighter version of a 25-pip one,
it is a different bet. Measured over the fixtures:

| stop size | trades | win | stopped out | avg (1-pip spread) | 95% CI |
|---|---|---|---|---|---|
| 0–5 pips | 14 | 64.3% | 35.7% | +3.55 | **−0.38 … 7.48** |
| 5–10 | 81 | 56.8% | **43.2%** | +6.23 | 3.17 … 9.28 |
| 10–15 | 110 | 49.1% | 40.0% | +5.69 | 2.17 … 9.21 |
| 25–40 | 324 | 25.9% | **20.1%** | +8.50 | 4.61 … 12.39 |

Tight stops are hit **about twice as often**, and the tightest band's interval
spans zero once a spread is charged while every wider band stays clear of it.
The structural reason is that a 1-pip spread is a quarter of a 4-pip risk
before the trade starts — and since the stop is a fraction of the 26-bar
range, a tiny one means the range itself has collapsed.

**`cooldownMinutesAfterStop: 60`.** Three entries on one pair, one after
another, all stopped, is the same wrong read taken three times: the
conditions that produced the first signal are still there when the second
fires. The pause does not improve the read, it limits what one of them costs.
Only a genuine stop starts it — a trade that banked a target and then had its
remainder stopped is a winner, and a break-even close was at a profit by
design, so neither pauses the pair.

**What they measure.** Nothing, and that is the honest answer:

| | trades | win | stopped out | avg (1-pip spread) | 95% CI |
|---|---|---|---|---|---|
| neither rule | 1204 | 28.7% | 24.7% | +6.87 | 4.76 … 8.98 |
| min stop only | 1141 | 26.9% | 23.3% | +7.04 | 4.82 … 9.26 |
| cooldown only | 1169 | 28.6% | 24.1% | +6.75 | 4.62 … 8.88 |
| **both (live)** | **1112** | **26.6%** | **23.0%** | **+6.87** | **4.64 … 9.11** |

7.6% fewer trades, a slightly lower stop-out rate, and an average that does
not move. They buy fewer bad tickets and fewer clustered losses, not an edge.

One caveat on the cooldown's size: these fixtures are 1H, where sixty minutes
is a single bar, so it can only ever block the next one. The scanner runs 30M,
where the same hour blocks two — so the live effect is larger than the table
shows, and the table is not evidence that it is small.

> ### ⚠ The pip convention changed, and every average below moved with it
>
> A trade is now credited with **the distance from its entry to the furthest
> level it reached** — a ticket whose TP3 sits 66 pips out makes 66 pips when
> it gets there. It used to be credited with the position-weighted figure:
> each fill's distance times the third it closed, so that same trade made 44,
> and a trade that banked only TP1 made about 8 rather than 22.
>
> **This inflates every average, and it does not mean the rule got better.**
> Winners are credited roughly three times more; losers are credited exactly
> the same, because a stop with nothing banked always closed the whole
> position. Expectancy therefore rises mechanically:
>
> | Same trade | weighted | target-distance |
> |---|---|---|
> | TP1, remainder stopped at break-even | +8.00 | **+22.00** |
> | TP2, remainder stopped at break-even | +22.33 | **+44.00** |
> | TP3, all three banked | +44.00 | **+66.00** |
> | SL, nothing banked | −22.00 | −22.00 |
>
> So read the averages below as *what a signal channel would report*, not as
> what one position returns. Win rates, trade counts and the TP/BE/SL splits
> are unaffected — the exit rule itself did not change, only what each
> outcome is credited with.

What it does, against the same rules with a single target. **Re-measured
under the new convention**; win rates and splits are directly comparable to
the old table, the averages are not:

| Exit rule | Trades | Win | TP3 | TP2 | TP1 | BE | SL | Average |
|---|---|---|---|---|---|---|---|---|
| single 3R target | 1214 | 9.9% | — | — | 9.9% | 64.7% | 25.4% | +1.49 pips |
| single 2R target | 1449 | 15.1% | — | — | 15.1% | 58.9% | 26.0% | +1.61 pips |
| **1R/2R/3R, thirds (live)** | **1204** | **28.7%** | **10.3%** | **5.1%** | **13.4%** | **46.6%** | **24.7%** | **+7.87 pips** |

The live rule's interval is **+5.76 … +9.98**, which excludes zero — and that
is the convention talking, not a discovered edge. Under the weighted figures
the same sample measured +0.13 with an interval spanning zero, and nothing
about the entries or the exits changed between the two tables. A scale-out
rule is flattered by target-distance accounting precisely because it reaches
more targets; that is an artefact of what is being counted.

Every other measured average in this document was taken under the WEIGHTED
convention and has not been re-run. Treat those numbers as the record of how
the variants compared to each other, which is what they were for, rather than
as figures to put beside these.

**It roughly doubles the share of trades that take money out** — 27.8%
against 14.4% — for the same average. That is the whole effect, and it is
worth being precise about what kind of effect it is: scaling out does not
create an edge, it redistributes the same expectancy into more, smaller
wins. The average and its interval barely move (+0.13, −1.33 … +1.59).

Where the targets sit matters more than how the position is split. Equal
thirds and a 50/30/20 split measure identically (+0.13 against +0.14); but
0.5R/1R/1.5R gives a 48.1% win rate at −0.04 pips, and 2R/4R/6R gives 13.7%
at +0.23. Nearer targets buy win rate with size, further ones the reverse,
and every one of them sits inside the same interval around zero.

### Break-even: at +10 pips the stop moves to +1 pip

Once a trade is 10 pips in profit the stop is pulled to **one pip past the
entry**, so from then on the trade cannot cost anything at all. Three
outcomes exist instead of two, and the history records them apart: **TP**,
**BE** (scratched — the open profit given back, the risk not) and **SL** (the
full risk).

**Why a pip past the entry rather than on it.** A stop resting exactly on the
entry gives the spread back every time it is hit, and this rule scratches
most of the trades it touches — so the commonest single outcome of the whole
strategy would be "lose the spread". One pip the profitable side makes that
outcome cost nothing: with a 1-pip spread a scratch nets exactly zero, which
`realData.test.ts` asserts on every fixture.

**The intrabar problem, and the conservative answer.** A bar that trades 10
pips up may also trade down through the original stop, and a candle cannot
say which came first. Arming inside that bar would let the backtest pick the
order that flatters the rule — a scratch instead of a full loss — on exactly
the bars where the choice is worth most. So **the trigger bar is still
resolved against the original stop** and the move applies from the next bar.
Every number below therefore *understates* what break-even does.

It lives in `stepExit` in `signalTicket.ts`, which is the single place that
decides whether a bar ended a trade. The detector calls it (it has to know
when a pair is free again), the backtest calls it, and the live scanner calls
it when resolving stored trades. One rule, three callers — the same shape as
one-trade-per-pair, for the same reason.

**What the trigger does**, five pairs, 1 pip of cost, locking +1 pip:

| Trigger | Trades | Win | BE | SL | Average | 95% interval |
|---|---|---|---|---|---|---|
| off | 276 | 52.5% | — | 47.5% | **−2.67 pips** | −9.00 … +3.66 |
| +5 pips | 1544 | 19.2% | 63.6% | 17.2% | +0.85 pips | −0.15 … +1.86 |
| **+10 pips (live)** | **1194** | **27.8%** | **47.2%** | **25.0%** | **+0.13 pips** | **−1.33 … +1.59** |
| +15 pips | 956 | 34.0% | 34.9% | 31.1% | −0.11 pips | −2.08 … +1.87 |
| +20 pips | 797 | 39.5% | 25.7% | 34.8% | −0.07 pips | −2.55 … +2.40 |

**And what the locked pip does: almost nothing**, which is worth stating
plainly because the reasoning behind it is sound. Per trade it works exactly
as intended — a scratch nets zero instead of −1. In aggregate it cancels,
because a stop at +1 is *reached sooner* than a stop at the entry, so there
are more scratches and fewer winners:

| Stop locks in | Trades | Win | BE | Average | 95% interval |
|---|---|---|---|---|---|
| entry (+0) | 1160 | 29.0% | 45.9% | −0.02 pips | −1.53 … +1.49 |
| **+1 pip (live)** | **1194** | **27.8%** | **47.2%** | **+0.13 pips** | **−1.33 … +1.59** |
| +2 pips | 1221 | 26.9% | 47.8% | +0.37 pips | −1.06 … +1.80 |
| +3 pips | 1262 | 26.0% | 48.2% | +0.58 pips | −0.82 … +1.99 |
| +5 pips | 1308 | 24.2% | 49.8% | +1.28 pips | −0.06 … +2.62 |

The difference between +0 and +1 is 0.15 pips a trade against an interval of
±1.5 — inside noise. What the column does show is a drift: the further
the stop is moved, the better it measures — the shape of a trailing stop
rather than a break-even one. +5 is the best row and is the first result in
this document whose interval very nearly excludes zero (−0.06 … +2.62). That is a different rule from the one asked for, and it
is not what runs.

**It does what it was asked to do.** Without it the same rules take only 276
trades at −2.67 pips each and stop out on 47.5% of them; with it the stop-out
share falls to 25.0% and the average comes back to zero. The losses being
avoided are real ones.

**It does not create an edge, and the table should not be read as finding
one.** Every interval here contains zero. What changed is the *sign of the
point estimate*, from a measurable loss to something indistinguishable from
nothing. +5 pips measures best but is within noise of +10, and choosing the
best row of a six-row sweep on one sample is how in-sample tuning starts.

Two consequences worth seeing:

- **The trade count more than quadruples.** A scratch ends a trade early,
  which frees the pair early, so the system takes 1194 trades instead of 276.
  That is 1194 spreads paid instead of 276 — the rule is not free, and the
  locked pip exists precisely to stop the scratches paying it.
- **The win rate falls from 52.5% to 27.8%, and that is not a warning
  sign.** Those 276 trades without break-even ran to a target or to a full
  stop with nothing in between, so half of them "won" and half lost the whole
  risk. With break-even most trades end at zero instead, which is a smaller
  win rate on a much larger number of much cheaper trades.

**A fixed pip trigger is a blunt instrument** and the figures hide it. Against
the average 36-pip stop, 10 pips arms at roughly a quarter of the risk — but
the breakout worked example risks 7.2 pips, so there the same 10 pips is past
1.3R and arms only just short of the target. A trigger set as a fraction of
the risk would behave identically on every trade. This is the rule as asked
for; the alternative is a one-line config change away.

### The two entries, in the article's words

**Tenkan/Kijun trend continuation pullback:**

> Price above the Cloud (green coloured).
> - Tenkan-sen (Conversion line) is above Kijun-sen (Base line).
> - Pullback touches or dips slightly below Tenkan-sen (Conversion line) or Kijun-sen (Base line).
> - Price closes above Kijun-sen (Base line) with a bullish candlestick.

**Kumo breakout:** *"Price breaks above the cloud. Cloud is turning bullish
(Span A crossing above span B)."*

Both are **two-stage**, and that is not a detail. The touch and the confirming
close are different events on different bars — in the article's USD/JPY
example the dip is in the morning and the confirming hourly close at 1pm — and
the span twist arrives after the break in both of its breakout examples, three
hours later on AUD/USD and twenty-six on NZD/USD. A single-bar test of either
rule would reject the article's own illustrations, so each is a state machine
that arms on the first event and waits for the second.

**Chikou** is compared with *"its prior 26-period price"* — that bar's
**close**, not its high or low. A retired strategy here used the stricter
whole-range test; that is a different rule and it is gone.

### Chikou on both entries: a reading, and a measured one

The article attaches the Chikou filter to the breakout, and separately says
the approaches work together. Whether it also gates the pullback is therefore
a *reading* rather than a given, and it is the one real open question in the
strategy — so it is a config flag, `chikouFiltersPullback`, measured both ways
through the same harness. Turning it off admits ~8 more trades and moves the
average by 0.2 pips: it decides very little, which is itself worth knowing.

### Audit against the sources: four sentences the default does not enforce

Re-read against both sources — OANDA's guide and HowToTrade's *Ichimoku Cloud
Trading Strategy* PDF — the detector follows the rules closely, with four
gaps. Each is now a config switch. **Live runs with only D (`pullbackSameBar`)
on**; A, B and C are off. Tests in
`ichimokuSystem.test.ts` prove on real bars both that the detector breaks the
sentence with the switch off and that the switch stops it. They also pin the
live combination.

| Switch | Sentence it enforces | What the detector does with it off |
|---|---|---|
| `pullbackNeedsCloudColour` | OANDA: *"Price above the Cloud (**green coloured**)"*; HowToTrade: *"price is above a green cloud"* | takes a long above a **red** cloud |
| `maxDipBeyondLine` (e.g. `0.15` × 26-bar range) | *"touches or dips **slightly** below"* | counts any plunge through Kijun as a touch |
| `twistMustCross` | *"Cloud is **turning** bullish (Span A **crossing** above span B)"*; HowToTrade: *"turns from red to green"* | fires if the leading cloud was **already** green |
| `pullbackSameBar` | the four pullback conditions, read on one candle | needs the confirming close on a **later** bar than the touch |

Measured on the five 1H fixtures at 1 pip of cost:

| Variant | Trades | Avg pips | 95% interval | Pullback | Breakout | Split, 1st / 2nd half |
|---|---|---|---|---|---|---|
| Default (today) | 1194 | +0.13 | −1.33 … +1.59 | +0.26 | −0.03 | pull +1.43 / −0.94 · brk −0.49 / +0.42 |
| cloud colour | 1049 | −0.12 | −1.65 … +1.40 | −0.11 | −0.13 | pull +1.71 / −2.03 |
| dip ≤ 0.15 × range | 1159 | +0.05 | −1.46 … +1.55 | +0.11 | −0.03 | pull +1.63 / −1.44 |
| twist must cross | 680 | −0.08 | −2.12 … +1.96 | −0.51 | **+0.87** | brk −0.37 / +2.10 |
| **same-bar pullback (live)** | **1204** | **+0.58** | **−0.89 … +2.06** | **+0.99** | **−0.02** | pull +2.11 / −0.15 · all trades +1.13 / +0.03 (was +0.63 / −0.36) |
| strict OANDA (colour + dip + cross) | 561 | +0.15 | −2.12 … +2.42 | −0.28 | +0.87 | — |
| A + D | 1061 | −0.30 | −1.83 … +1.23 | +0.10 | −0.75 | all trades +0.37 / −0.97 |

**Following the rules more literally does not create an edge.** Every interval
spans zero. Two results are worth watching: `pullbackSameBar` improves the
pullback in **both** halves of the data, and `twistMustCross` improves the
breakout in both halves but costs the pullback, because a breakout that waits
longer for a real cross blocks pullbacks while it waits.

**Why D alone, and not A + D.** A + D measured worse than either switch alone
and worse than the old default in both halves. It dropped breakouts from
−0.03 to −0.75 although neither switch touches the breakout rule: with one
trade per pair, changing which pullbacks fire changes when each pair is free,
and so which breakouts it takes. D alone beats the old default in both halves.
It is still inside the noise. The figures in **What it says, at 1 pip of
cost** below are for the old default (all switches off).

Not done, and noted: HowToTrade's **Kumo retest** entry (break, pull back
*to the cloud*, hold, enter) has no equivalent here: a dip into the cloud
expires the pullback instead. Separately, TradingView's built-in Ichimoku is
understood to plot the Senkou spans and Chikou at an offset of
`displacement − 1` (25 bars), while this code shifts by 26. If so, the cloud
here sits one bar off the charts in OANDA's examples. That is unverified, so
check it against a live chart before changing anything.

### Entry C: the Kumo retest (built, off in live)

HowToTrade's *"Ichimoku Cloud Break – Pullback Strategy"*: after price is
clear of the cloud, *"wait for the price to pull back to the green Ichimoku
Cloud"* and, *"once the price tests the Ichimoku cloud channel and fails to
break it, … enter a position with a tight stop-loss"*. Before this, a dip
that closed inside the cloud simply cancelled the pullback setup, so the trade
could not exist. It is `kumoRetest` in `config/ichimokuStrategy.ts`.

```
prev bar closed clear of the cloud (above, for a long)
        │
low reaches the near edge, stays above the far edge, cloud green ─▶ ARM
        │   closes INSIDE the cloud are allowed while it waits
        │   cancelled by any low through the far edge, or after 26 bars
        ▼
a bar closes back above the cloud, bullish, cloud green, Chikou clear
        │   may be the touch bar itself (a bounce)
        ▼
SIGNAL — stop just beyond the deepest low of the retest (+ 0.1 × 26-bar range)
```

It never replaces a breakout still waiting for its twist. It does replace a
waiting pullback, because a dip that reached the cloud passed Kijun on the
way. A close back out of the cloud while a retest waits is that retest's
confirmation, not a new breakout.

Measured on the five 1H fixtures at 1 pip of cost, against live (D on):

| | All trades | Avg pips | 95% interval | Max DD | Halves | Retest trades |
|---|---|---|---|---|---|---|
| Live, no retest | 1204 | +0.58 | −0.89 … +2.06 | 995 | +1.13 / +0.03 | — |
| + retest | 1225 | +0.84 | −0.66 … +2.33 | 706 | +1.52 / +0.15 | 153 at **−0.59** |
| + retest, Chikou off | 1289 | +0.93 | −0.50 … +2.37 | 738 | +1.62 / +0.24 | 217 at +0.30 |
| + retest, 8-bar window | 1230 | +0.82 | −0.67 … +2.30 | 721 | +1.43 / +0.19 | 151 at −0.32 |

**Why it is off.** The system improves with the retest on, but the retest's own
trades lose (−0.59, interval −4.92 … +3.73). The gain is in the breakouts,
which go from −0.02 to +0.92: with one trade per pair, a retest that fires
keeps the pair busy and so crowds out breakouts. That is a side effect of
timing, not evidence that the retest works, and it is the kind of result that
does not carry over to new data. Its average stop is 30 pips against the
pullback's 35, so it is only a little tighter.

### The stops are structural, and the article does point at them

An earlier draft of this README said the article gives nothing about stops.
That was wrong, and the correction changed the code. It calls Kijun-sen
*"dynamic support and resistance"* and the Kumo *"a potential future support
zone"* — which is exactly where a stop belongs:

| Entry | Stop | Why there |
|---|---|---|
| Pullback | just beyond **Kijun-sen** | the trade's premise is that the base line holds; if it does not, the reason for the trade is gone |
| Breakout | just beyond the **far cloud edge** | the trade's premise is that price has left the zone — a stop inside the cloud would be taken out by the cloud it just crossed |

"Just beyond" is `0.1 × the 26-bar range`, and the buffer is ours. The range
needs no new indicator because **Kijun-sen is the midpoint of the 26-bar
high-low range**, so that window's width is a volatility measure Ichimoku
already contains.

This makes the two entries risk very different amounts — the pullback averages
a 44-pip stop against the breakout's 49 — which is why every result below is
split by entry and the history page groups by it. Pooling them would add
unlike bets and report the sum.

### What is ours, stated plainly

The article specifies entries and points at the structures a stop belongs on.
Everything else is a choice, and these are the choices:

| Ours | Value | What the article says |
|---|---|---|
| Target | 2× the risk | nothing at all |
| Stop buffer | 0.1 × the 26-bar range | names the structure, not a distance |
| Breakout wait | 52 bars for the twist | no limit |
| Pullback wait | 26 bars for the close | no limit |
| Chikou on the pullback | on | attaches it to the breakout only |

The two waiting windows need to exist — a setup cannot stay armed forever —
and the measured behaviour of each is in the tests rather than assumed:

- **The confirmation window never binds.** The close that confirms a pullback
  arrives on the *very next bar* in 537 of 560 cases, and the longest wait on
  any pair is 6 bars. At 26 it is a guard against a stale setup, not a tuning
  knob, so the pullback rule is effectively parameter-free. `ichimokuSystem.test.ts`
  pins that, so if a change ever makes the value matter it shows up as a test
  failure rather than a mystery in the backtest.
- **The twist window trades one entry for the other.** A breakout waiting for
  its twist holds the pair, so the pullback cannot arm underneath it.
  Shortening the wait releases the pair and a pullback fires instead — which
  is why tightening it *adds* a handful of signals while removing more. Also
  asserted, because it reads like a bug.

### 78 bars, not 104

The detector reports nothing until it has 78 bars: Senkou B's 52 plus the
26-bar displacement, so a cloud is actually **in effect** at the bar being
judged. That number was 104 until this change, because the 26-bar range window
was *added* on top rather than taken as a maximum — and by bar 78 a 26-bar
range has been available for fifty bars. The extra 26 bought nothing and cost
something real: a signal at bar 78, which a 5000-bar run reports quite
happily, vanished entirely from an 80-bar run of the same candles. A guard
that rejects a series the detector could analyse is not conservative, it is
inconsistent, and it made truncation behave differently from the real thing
for reasons unrelated to causality. The test now asserts the guard equals the
first bar the detector will answer for.

### Validated against real candles

Two files, deliberately split:

- **`ichimokuSystem.test.ts`** tests the **rules**. Each condition OANDA
  states is checked against 5000 real bars on three pairs: no signal inside
  the cloud, Chikou against the prior 26-period close on every signal, the
  twist present on every breakout, a real pullback behind every pullback, the
  break a *transition* rather than a trending state, each stop on the correct
  structure. Plus the purity test over every strategy file.
- **`realData.test.ts`** tests **breadth and integration**: the same detector
  over all five fixtures, both entries firing on every pair, stops sized like
  real price distances (the check that catches a pip size applied to the wrong
  quote currency, which on a yen cross is a factor of 100), and the
  backtest's causality on top of the detector's.

Both assert **it reads no bar it could not have seen**. That is the test
everything else rests on: a strategy that peeks at later bars prints an edge
that does not exist, and nothing downstream can detect it — every metric and
confidence interval is computed faithfully from a fiction.

### Where these figures came from

**The backtest has been removed — the page first, and now the engine.** It
was a measurement tool, not a product feature, and it kept pulling attention
and effort towards measuring the strategy instead of running it.

So the numbers in the rest of this section are a RECORD, not something you
can reproduce from this repository any more. They were measured by replaying
the checked-in fixtures through the same detector and the same
`ticketLevels()` the live trade-plan card uses, which is why they described
the live rules at the time they were taken. They are kept because the
reasoning around them — why entry is the bar's close, why an ambiguous bar
goes to the stop, why an open trade counts as nothing — still governs the
code. Treat the tables as history.

What the site shows instead is what the strategy has actually SAID: the
recorded signals, per pair, on the signals page, and their outcomes as price
resolves them.

| Rule | Why |
|---|---|
| **Entry is the signal bar's close** | A price that traded, by definition — so there is no fill rule and no no-fill count |
| **The trade is live from the next bar** | The fill is at the close, so that bar's high and low are both already past |
| **Same-bar ambiguity → the stop wins** | OHLC cannot order the two, and the alternative invents wins |
| **A trade still open at the end is not counted** | Assuming a result either way is how a losing run gets hidden |

The first rule is the honest version rather than a kinder one. Entry used to be
a resting limit at an EMA, which meant deciding whether each touch bar had
actually reached the line: a third had not, and filling them anyway was worth
**+0.23R a trade across 1105 trades** of pure fiction (on the worst pair the
fillable trades totalled −9R while the unfillable ones "made" +34R, with
entries up to 4.8 pips better than the bar's own extreme). A market order at the close
cannot be flattered that way.

Signal count and trade count are now **the same number**, and that is the
point of the change described above: the detector only reports a signal the
pair was free to take. 1199 signals, 1199 trades, nothing crowded out and
nothing filtered. The `SKIPPED` column on the page is a cross-check that
should read zero.

Of those 1199, **1194 resolved** inside the data and 5 were still running when
it ended. The results table below counts the 1194: an open trade has no result to
report — not even a partial one, so a trade that has banked two targets and
is still running on its last third counts as nothing until it is flat.

### What it says, at 1 pip of cost

The five traded pairs, 5000 1H bars each, 3 Dec 2025 – 23 Sep 2026. **These
numbers are all new**: structural stops replaced range-sized ones, which
changes every trade in the book.

| Entry | Trades | Win | TP3 | TP2 | TP1 | BE | SL | Average | 95% interval |
|---|---|---|---|---|---|---|---|---|---|
| Pullback | 692 | 29.6% | 72 | 36 | 97 | 300 | 187 | +0.26 pips | −1.49 … +2.00 |
| Kumo breakout | 502 | 25.3% | 44 | 18 | 65 | 264 | 111 | −0.03 pips | −2.54 … +2.47 |
| **Both (live)** | **1194** | **27.8%** | **9.7%** | **4.5%** | **13.6%** | **47.2%** | **25.0%** | **+0.13 pips** | **−1.33 … +1.59** |

**Indistinguishable from zero, which is a change from what it was.** With a
single target and no break-even stop these same entries measured **−6.09 pips
a trade**, and the Kumo breakout measured −13.13 with an interval of
−22.35 … −3.91 that did not contain zero — a measurable loss, the only statistically significant result
this project has produced. Moving the stop to +1 pip at +10 pips of profit removes it:
the breakout comes back to −0.03, and every interval now spans zero.

So the honest summary changed from "this loses money" to "this does
nothing measurable". That is a real improvement and it is not an edge. The
table above should not be read as finding one: with 1194 trades the interval
is ±1.5 pips, which is wide enough to contain any small edge and any small
loss alike.

Every fixture is a pair the scanner trades, so this table covers exactly the
pairs the live system runs. That was not true until recently: a GBP/JPY fixture
left over from an earlier strategy sat in the directory, and because the
page's pair list came from the directory rather than from `config/pairs.ts`,
it was published alongside pairs that are actually traded. It has been
deleted and `config/fixtures.test.ts` now fails if a fixture and the
scanner's list ever diverge again.

The interval still spans zero, so this is not a proof of a losing strategy
either — but the point estimate is a loss, and unlike the previous version of
this section it does not improve under scrutiny:

| Period | Trades | Average | 95% interval |
|---|---|---|---|
| First half | 642 | +0.63 pips | −1.56 … +2.82 |
| Second half | 552 | −0.44 pips | −2.31 … +1.43 |

**The halves now disagree in sign**, which is what "nothing measurable" looks
like from the inside: +0.63 then −0.44, both intervals straddling zero and
each containing the other's estimate. Before break-even the two halves agreed
(−5.57 and −7.05) because there was a real loss for them to agree about.

#### Is it the entries or our exit?

Worth separating, because the exit is entirely ours and could be the whole
problem. So: forward return after every signal, with **no stop and no
target** — where price actually went, with the exit rules taken away.

| Entry | n | 1 bar | 4 bars | 12 bars | 26 bars | 52 bars | 104 bars |
|---|---|---|---|---|---|---|---|
| Pullback | 695 | +0.08 | −0.50 | +2.21 | +3.82 | +5.24 | **+5.56** |
| Kumo breakout | 504 | +0.20 | +0.59 | −0.49 | −0.14 | −2.09 | **−5.12** |

This is the clearest picture in the document of why the two entries differ.
Price drifts **with** the pullback for a hundred bars after it fires, reaching
+5.6 pips, and **against** the breakout, reaching −5.1. An entry whose result
decays the longer it is held is an entry taken after the move rather than
before it — which is what the breakout's measurable loss was, before the
break-even stop papered over it.

Note the exit rules are absent here, so break-even cannot flatter these
numbers. What it changed is the *sample*: with pairs freeing up sooner the
detector fires far more often, so this now rests on 834 and 536 observations
rather than a couple of hundred.

**The exit turned out to matter more than that question assumed.** When it
was first asked — before the break-even stop — the answer was "not the
exit": no reward multiple and no stop buffer produced a positive average, so
the loss looked like a property of the entries. Moving the stop to +1 pip at
+10 pips of profit then removed the loss, which means the exit was carrying a
large part of it after all.

What survives that correction is the shape above. The pullback's forward
return is positive and rising; the breakout's is negative and falling. The
break-even stop does not change that — it stops the breakout *paying* for it,
by closing those trades before the drift has time to work against them.

**None of this says OANDA's rules are bad.** It says that on 1H majors over
nine months, implemented as faithfully as I can read the article, they did not
produce a measurable edge in this harness. The article is explicit that the
Cloud *"performs poorly in tight, choppy, or scalping conditions"*, and hourly
FX majors spend a great deal of time exactly there. It also recommends pairing
the Cloud with RSI or Stochastic, which is not implemented because it
contradicts the pure-Ichimoku rule and would fail the purity test.

**What this does not prove**, stated on the page itself:

- **It does not cover every pair traded.** USD/CHF and NZD/USD are scanned
  live and have no checked-in candles.
- **The scanner runs 30M and every fixture is 1H.** Nothing here is settled
  for the timeframe actually traded.
- **One period.** Dec 2025 – Sep 2026 is nine months of one regime.
- **The pairs are correlated.** EUR/USD, GBP/USD and AUD/USD are largely the
  same dollar trade, so 1194 trades are worth fewer than 1194 independent
  observations and the interval is narrower than it should be.
- **Break-even assumes the stop fills at the price it was moved to.** In a
  fast market it will not: a stop is a market order once touched, and 1194
  trades mean 1194 chances to slip. The locked pip is one pip of cushion
  against that, and one pip is not much of one.
- **Much of the improvement is trades not being taken to their loss**, not
  trades being won. 47.2% of them now end at zero. A strategy whose central
  outcome is "nothing happened" is still paying a spread to find that out
  1194 times — the locked pip covers that spread, which is the whole of what
  it does.
- **Costs are a flat estimate.** Real spreads widen at the open and on news.
  Swap is not modelled.
- **Every setting that is ours was chosen after seeing these candles**, and
  the break-even rule most of all: both its trigger and its locked distance
  were measured against five alternatives each, on the same sample. A +5
  trigger and a +5 lock each scored best, and picking either on that basis
  would be choosing the top row of a sweep — so the numbers asked for, +10
  and +1, are the ones that run.

### The strategies that are not here, and why

**Three selectable strategies** existed for exactly one commit. Our gated
Kijun pullback, OANDA's pullback and OANDA's breakout were each a detector
behind a common interface, with chips on the scanner and the backtest page to
pick between them, and the scanner recorded all three on every pass so the
history could compare them. The measured ordering was consistent and held
across a time split — ours +3.89 pips a trade, their pullback −0.99, their
breakout −3.47.

It was still the wrong design, and the numbers were a distraction from that.
The article those two came from presents its approaches as **one method whose
parts work together**; running them as rivals measured the parts against each
other and never ran the method. The Chikou filter is the clearest case — as a
separate strategy's internal detail it gates a breakout, and as part of one
system it is a confirmation available to both entries, which is what it now
is. Collapsing the three into one changed the stops from range-sized to
structural and made every previous number obsolete, which is why the measured
results above share no figures with the ones this paragraph quotes.

Their database rows are still on disk under their own strategy ids, and the
reads filter them out rather than relabelling them (`db/migrations/0004`):
same entries, different stops, so their recorded outcomes answer a question
nobody is asking any more.


**EMA50 touch** came first: a band around a 50-period EMA sized by ATR, with
Ichimoku bolted on as a five-check annotation. Measured on these same
fixtures, the touch alone was worth **−0.13 pips a trade at a 35.7% win rate
against the 36.0% it needed to break even** — nothing. All of the edge lived
in the Ichimoku score the rule did not act on, which is what this strategy is.
Its database rows are still on disk (see `db/migrations/0002_ichimoku.sql`);
its code is not.

**A TK cross** (Tenkan crossing Kijun) was built and measured as the
alternative Ichimoku trigger. It loses, and loses *more* with more
confirmation — the signature of an entry that is simply late. Removed.

**A multi-timeframe confluence engine** — market structure, S/R, chart
patterns, 21 candlestick patterns — was built earlier and removed. It and the
EMA strategy were both validated against a synthetic market generator written
alongside them, and that generator injected trends 45% of the time, which
flatters a trend-following strategy by construction. It reported +0.39R a
trade in "trending" conditions, clean parameter sweeps, a tidy knee in the
tuning curve. On real OANDA data:

```
172 trades      −0.097R per trade
win rate 30.8%  (34.1% needed at the observed 1.93:1 payoff)
95% CI          −0.308R to +0.113R      ← spans zero
```

**The lesson worth keeping:** a generated market can establish that an engine
is *causal* (it does not read future bars), that its *tickets are coherent*
(stop the right side of entry, reward/risk as claimed), and that it *does not
throw*. Those are real and worth testing. It cannot establish that a rule
works. Using it for that produced three rounds of tuning against noise, and
every number reported along the way was wrong in the same direction.

## 5. Position-size calculator

Pure functions in `src/lib/positionSize.ts`, tested in `positionSize.test.ts`. Account currency is USD.

```mermaid
flowchart TD
    I[balance, risk %, pair, entry, SL, TP] --> V{valid?}
    V -- no --> E[show errors]
    V -- yes --> D[direction = SL < entry ? LONG : SHORT]
    D --> P["pip = 0.01 if quote is JPY else 0.0001"]
    P --> Q{quote currency}
    Q -- USD --> Q1[1]
    Q -- "base is USD (USD/JPY…)" --> Q2[1 / entry]
    Q -- "cross (EUR/JPY…)" --> Q3[live USD/XXX or XXX/USD rate]
    Q1 & Q2 & Q3 --> PV["pip value per lot = 100,000 × pip × USD-per-quote"]
    PV --> L["lots = risk / (stop pips × pip value), floored to 0.01"]
    L --> R["loss, profit, R:R"]
```

Worked example (unit test): USD/JPY at 150.00, stop 150.50, $10,000, 1% risk
→ 50 pips, pip value $6.67/lot, **0.30 lots**.

---

## 6. Signal history

The strategy runs in the browser, which means it only runs while a tab is
open. A history assembled that way records when somebody was looking at the
site, not what the market did — an earlier version of this project threw away
421 rows for exactly that reason. So the history is written by a server-side
scanner and the browser only reads it.

```mermaid
flowchart LR
    A["GitHub Actions<br/>on a schedule, Mon–Fri"] -->|"POST /api/scan<br/>OIDC token"| B["api/scan.js"]
    B --> C["Yahoo candles"]
    C --> D["every detector<br/>+ ticketLevels()"]
    D -->|"new, closed bars"| E[("Neon Postgres<br/>signals")]
    B -->|"open trades"| F["resolveBar()"]
    F -->|"TP / SL / expired"| E
    E -->|"GET /api/signals"| G["/history page"]
```

**One strategy, two runtimes.** The scanner does not re-implement anything.
`scripts/bundle-strategy.mjs` compiles `src/services/strategy/serverEntry.ts`
to `server/strategy.bundle.mjs` during the build, so the server executes the
same functions the browser does — including `resolveBar`, which is the
backtest's own take-profit/stop rule. `server/scanner.test.mjs` replays a
fixture through both and requires the same verdict on every trade.

It applies the backtest's pessimistic rules, for the same reason:

1. **Entry is the signal bar's close** — a price that traded by definition, so
   there is no fill rule and no `nofill` outcome. The previous strategy rested
   a limit at the EMA and had to turn away about a third of its touches.
2. **The trade is live from the next bar.** The fill is at the close, so
   nothing that bar did can decide the trade in either direction.
3. **Same-bar ambiguity goes to the stop.**

Every strategy is recorded on every pass, on the same candles, so the history
can compare them rather than describe whichever rule a browser happened to
have selected. Signal ids are namespaced by strategy, so three rules firing on
one bar are three rows and never a collision.

Because the three have different conditions, the checks are stored as the list
each detector produced rather than as named columns — see
`db/migrations/0003_strategies.sql` for why a union of booleans could not
work. The table also still holds rows from the retired EMA strategy: they are
real observations, so `0002_ichimoku.sql` dropped its indicator columns and
kept the rows. Every read filters by `strategy`, so none of them are mixed
into one total; `server/db.test.mjs` pins that, including the upgrade applied
to a table that already has rows in it.

Results are stored in **pips**, raw — no spread. The backtest charges a spread
because it asks whether the strategy would have made money; this table records
what price did.

### The history restarts on 2026-11-30, and nothing carries over

The stored signals were deleted (`db/migrations/0008`). They were written
before one-trade-per-pair existed, when the scanner recorded every signal in
its lookback window as its own open trade — so pairs accumulated several at
once and the page's first screen was a row of positions nobody had taken.
They could not be repaired either: they ran under one target, no break-even
stop and several positions per pair, so their outcomes answer a question
nothing asks any more. The rows were copied to `signals_archive_2026_11_28`
first, because a delete against production is not undoable.

**Deleting them is not on its own enough**, and that is the part worth
understanding. The detector re-derives its whole 300-bar window on every
run, so the next scan after a wipe happily re-opens trades from bars that
predate it — and the restarted history begins already holding a position.

So there is a cutoff. `SCAN_SIGNALS_FROM`, defaulting to
**2026-11-30T00:00:00Z**, reaches the detector as `tradeFrom`: bars before it
feed the Ichimoku lines, which the cloud at Monday's open is drawn from, and
produce no signal and open no trade. The detector's `prevSide` still advances
through them, so a cloud break that happened on Friday is not reported as
Monday's.

It is off by default in `ICHIMOKU` (`tradeFrom: null`), so the backtest and
every measured figure above are unaffected. Once the date is well in the past
the setting is inert — every bar is after it — and it is kept rather than
deleted so the restart date stays on the record. `SCAN_SIGNALS_FROM=none`
switches it off; a value that cannot be parsed is ignored rather than read as
1970, which would lift the cutoff while looking like it was working.

### Authentication needs no setup

The workflow proves who it is with a **GitHub OIDC token** minted for that
run — `permissions: id-token: write` and nothing else. `/api/scan` verifies it
against GitHub's public keys and checks the issuer, the audience, the expiry
and, crucially, that the `repository` claim is this one. Every public repo on
GitHub can get a valid token from the same issuer; the repository check is
what makes the endpoint ours.

There is no shared secret to create, paste into two places, keep in step or
rotate, and a token copied out of a log expires in minutes. `SCANNER_TOKEN`
still works if one is configured, for driving the endpoint from something
that is not GitHub Actions.

The endpoint is **closed by default**: with neither a secret nor a known
repository configured, every request is refused rather than allowed.
`server/scanAuth.test.mjs` and `server/githubOidc.test.mjs` pin that, along
with `alg: none`, algorithm confusion, a wrong signing key, a tampered
payload, a token for another repository and one for another audience.

### Why GitHub Actions and not a Vercel cron

Vercel's Hobby plan runs a cron job **once a day, accurate to the hour**. The
strategy is evaluated on 30-minute bars, so that is useless. GitHub Actions
schedules are free and unlimited on a public repository and go down to five
minutes (`.github/workflows/scan.yml`).

**A bar is finished when its clock says so.** The recording filter used to
skip any signal whose bar was the NEWEST in the provider's response, as a
stand-in for "still forming". But the next bar does not appear in the feed
until a tick prints in it, so a scan seconds after a close still saw the
just-closed bar as newest and refused it — the signal then waited for the
whole next scan. Measured over a day of live rows, every signal landed 15
minutes after its bar closed, never sooner, while scans were running every
13. Comparing the bar's own close time against the clock removes that
delay, and still refuses a genuinely forming bar.

No signal is *lost* to a late trigger. Every run re-reads the last
`SCAN_LOOKBACK_BARS` closed bars (48 by default — 24 hours on 30M), and the
signal id is deterministic (`strategy|symbol|timeframe|barTime`) with
`ON CONFLICT DO NOTHING`, so a late run catches up and a repeated run writes
nothing twice.

That protects the record. It does not make a late signal tradeable — see
below.

### The schedule is late, and the site now says so

GitHub queues scheduled workflow runs at low priority and drops them under
load. Measured over the first 81 hours of real scheduling here: **12 runs, one
every 7.4 hours on average, the widest gap 9.4 hours** — against a `*/15`
cron. The lookback window means nothing is missing from the history, but a
signal written six hours after its bar closed is a historical note, not a
trade: the entry price in that row is a price that has been and gone.

So there are two triggers, and one indicator.

```mermaid
flowchart TD
    A["GitHub Actions · */5<br/>delivers every ~7.4 h"] -->|"OIDC token"| C["POST /api/scan"]
    B["External cron · */5<br/>delivers on time"] -->|"SCANNER_TOKEN"| C
    C --> D["authoriseScan()<br/>→ 'oidc' | 'token'"]
    D --> E["runScan({ source })"]
    E --> F[("scanner_runs<br/>started_at, ok, source")]
    F -->|"GET /api/signals?open=1"| G["scanHealth()"]
    G --> H["header pill<br/>green · amber · red"]
```

Both triggers hit the same endpoint, and running both is safe *by
construction*, not by luck: the scan is identical whoever asked for it, the
signal id is deterministic, and the insert is `ON CONFLICT DO NOTHING`. Two
triggers firing a second apart produce one signal and two run rows.

**Adding the external trigger.** `SCANNER_TOKEN` is already supported by
`server/scanAuth.mjs` — checked before OIDC, compared in constant time — so
this is configuration, not code. Any cron service that can POST with a header
will do (cron-job.org, Upstash QStash, an always-on box with crontab):

| Field | Value |
| --- | --- |
| Method | `POST` |
| URL | `https://www.ichialgo.world/api/scan` |
| Header | `Authorization: Bearer <SCANNER_TOKEN>` |
| Schedule | every 5 minutes |

Point it at **`www.`**, not the apex. `ichialgo.world` is a 308 redirect, and
curl drops the `Authorization` header when a redirect crosses hosts — so the
token would be silently stripped and the scan would come back 401 instead of
308, which is a much harder failure to read.

The Actions schedule stays as the free backstop. Keeping it costs nothing and
covers the cron service having an outage.

**The indicator.** A scanner that stops is invisible: no new signals, no
error, and a site that looks exactly like a quiet market. That is the worst
failure a signal product can have, because it is indistinguishable from
success, so nobody goes looking. `scanner_runs` has recorded every run since
migration 0001; nothing read it back until the header card did.

`src/lib/scanHealth.ts` turns the newest run into a verdict:

| Verdict | When | Shown as |
| --- | --- | --- |
| `fresh` | last run < 20 min ago | green |
| `late` | 20 min – 3 h | amber, "overdue" |
| `stale` | > 3 h | amber, "the trigger has stopped" |
| `failing` | last run errored, or started > 15 min ago and never finished | amber, with the error count |
| `closed` | outside Sun 22:00 – Fri 22:00 UTC | grey, no warning |
| `never` | the run log is empty and the market is open | amber |
| `unknown` | no heartbeat in the response | nothing at all |

Three of those rows are the careful ones:

- **`failing` outranks `stale`, and outranks the market being shut.** A
  trigger that fires every 5 minutes into a scan that errors every time is a
  different repair from a trigger that has stopped. Reporting the gap would
  send you to look at the cron, which is the part that works. And a scan that
  broke on Friday is still broken on Saturday.
- **`unknown` renders nothing.** A deployment from before this feature sends
  no `lastScan` field, and inferring "never run" from a missing field would
  paint a red warning on a perfectly healthy deploy. `undefined` (no field)
  and `null` (field present, table empty) are kept apart end to end.
- **`stale` at 3 hours is shorter than Actions alone delivers.** That is
  deliberate. With Actions as the only trigger the pill sits amber most of the
  day — not a miscalibration, but the 7.4-hour measurement finally on screen
  instead of buried in a workflow comment. It should go green when the
  external cron is connected, and that is the cheapest possible test of
  whether the cron is actually working.

The verdict is computed in the browser from a timestamp, never sent by the
server as a boolean: a server-computed `stale: true` would be frozen into the
15-second response cache and into any CDN copy — a verdict with a shelf life
shorter than the thing caching it.

`scanner_runs.source` (migration 0009) records which trigger ran each scan,
because with two triggers on one endpoint "is it running often enough?"
becomes "which one is delivering, and how often?", and that is not answerable
without it. It is nullable with no default: a run whose trigger was not
recorded must not read as a measured one.

### Getting told about it

A signal has a shelf life of about one bar. Once the scanner runs on time the
remaining gap is delivery: without this, the only way to learn about a trade
is to have a tab open and happen to look at the header, which for a 30-minute
system is a coin flip.

Set two variables and the scanner sends a Telegram message:

| Variable | Where it comes from |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | `@BotFather` → `/newbot` |
| `TELEGRAM_CHAT_ID` | message the bot, then read `result[0].message.chat.id` from `https://api.telegram.org/bot<TOKEN>/getUpdates` |

Both are required; with either missing the notifier is simply off, like the
database. `server/notify.mjs`.

```
 detector ──▶ admitted rows ──▶ recordSignals() ──▶ insert … ON CONFLICT
                                                     DO NOTHING RETURNING id
                                                              │
                                              ┌───────────────┴───────────────┐
                                              │ ids that ACTUALLY inserted    │
                                              └───────────────┬───────────────┘
                                                              ▼
                                                   formatSignal() per id
                                                              ▼
                                       announcements ──▶ notify() ──▶ Telegram
                                                              │
                                                  {sent, failed} ──▶ run log
```

**It fires on the insert, not on the detection, and that is the whole
design.** Every run re-reads the last `SCAN_LOOKBACK_BARS` closed bars — 48
by default, 24 hours on 30M — and re-detects every signal in that window. A
notifier hung off the detector would therefore re-announce up to a day of old
signals on *every single run*. `ON CONFLICT DO NOTHING … RETURNING id`
returns only rows that genuinely went in, so that set is the one
authoritative answer to "what is new?", and it is the set that gets
announced. `scanner.e2e.test.mjs` scans the same window twice against a real
Postgres and requires the second run to announce no entries.

**Banked targets are announced while the trade is still running**, which is
arguably the most useful message the system sends: it is the moment a trade
stops being able to lose. The resolver replays each open trade from its entry
bar on every scan, so it reports the same "two targets banked" on every run —
which is why `advanceTrade` writes only when the trade has gone further than
the row has ever been, and only a write is announced. Without that gate the
same message would arrive every fifteen minutes. `targets_hit` on the open
row is what the header card reads to say "TP2 banked".

Closures are announced too, from the `closeTrade` return value, which is
falsy for a row that was already closed — so a trade cannot be announced
twice either. **A trade closed by hand on `/admin` is announced the same
way**, by the same formatter: being told about every close except the ones
a person had to step in for would be the worst possible gap. The outcome
chosen there is also the count of targets banked, so closing at TP2 a trade
the scanner only saw reach TP1 records two and says "TP2 banked" — and it
cannot be closed as fewer targets than the row already reached. Without them the phone fills with entries and no outcomes,
which is how you lose track of what you are actually in. Every `tp*` reads as
a win, because a banked target cannot be given back.

Three smaller decisions that are not obvious:

- **The sends are awaited.** "Fire and forget" does not work on Vercel: the
  instance is frozen the moment the handler returns and an un-awaited promise
  is abandoned, usually before the connection is even open. Each send is
  awaited under a 4-second timeout instead, and cannot throw, so a dead
  Telegram costs the scan a bounded few seconds and nothing else. The e2e
  suite asserts that a scan whose every notification fails still records
  every row.
- **The message is plain text, with no `parse_mode`.** Telegram rejects a
  whole message whose markup it cannot parse, so a stray underscore in a
  future field would not garble the message — it would silently fail to
  deliver it.
- **`notified: {enabled, sent, failed}` goes into the run log.** `enabled`
  is there because without it `{sent: 0, failed: 0}` would mean both
  "switched off" and "switched on, nothing to say" — a configuration problem
  and a quiet market, indistinguishable. Swallowing the error
  is right for the scan and wrong for the operator: a notifier that quietly
  stopped is the same failure as a scanner that quietly stopped, and the
  whole point of the heartbeat above is that those must not be invisible.

### Asking the bot for the numbers

`/stats_daily`, `/stats_weekly` and `/monthly_stats`, in the group or in a private
message. The month runs from the 1st to today; `/monthly_stats 2026-12` asks for a
particular one, and `/stats_monthly` is the same command:

```
📊 DAILY STATS
Monday, 30 Nov 2026

Trades: 8
Pips: +199.0

✅ TP: 6
🛑 SL: 1
⚪ BE: 1

Times are UTC.
```

**The split always adds up to the trade count**, expired trades included. A
breakdown that does not reconcile with its own total is worse than no
breakdown, because a reader will trust it. An expired trade is counted and
carries no pips — it happened and was not measured, which is not the same as
it not having happened.

**The bot and the results image run the same code.** `periodRange` and
`buildPeriod` are exported through the strategy bundle, so what "today"
covers and how a trade is counted are decided once. If the bot counted rows
itself the two would answer the same question differently the first time
either changed, and the group would be told one number while the picture
showed another.

**It is a webhook, not polling** — long polling needs a process that stays
alive, which a serverless deployment has not got. `POST /api/telegram` takes
the updates, which means the route is necessarily public: Telegram will not
send a bearer token. What it does send is the secret given to `setWebhook`,
in `X-Telegram-Bot-Api-Secret-Token`, and that is what is checked against
`TELEGRAM_WEBHOOK_SECRET` in constant time. Without it, anyone who found the
URL could feed the bot fabricated updates and make it post into the group.

Registering it is one call:

```
https://api.telegram.org/bot<TOKEN>/setWebhook
  ?url=https://www.ichialgo.world/api/telegram
  &secret_token=<TELEGRAM_WEBHOOK_SECRET>
  &allowed_updates=["message"]
```

The route answers **200 even on failure**, deliberately. Telegram retries an
update it does not get a prompt success for, so a 500 would mean the same
reply posted twice. The one exception is a request that fails the secret
check, which is refused and never looked at.

Replies go to the chat that asked, not to the configured signal chat —
otherwise a private message would answer in the group, and anyone could make
the bot post there.

**Checking it without waiting for a signal.** A notifier can otherwise only
be proven by a trade firing, which happens when the market says so and not
when you have just finished configuring it — so the answer to "is this
working?" would arrive as a signal you never heard about. `POST
/api/scan?test=1` sends one message and reports exactly what Telegram said,
scanning and writing nothing. It is behind the same authentication as the
scan. From the Actions tab, run the `scan` workflow with **Send one Telegram
test message** ticked.

Failures carry Telegram's own description, because the status code alone is
the least useful part of the answer — `400` covers a wrong chat id, a kicked
bot and a missing permission, and each has a different fix:

| What comes back | What is wrong |
| --- | --- |
| `chat not found` | the chat id; a group id must keep its leading `-` |
| `Unauthorized` | the bot token |
| `bot was kicked` / `bot is not a member` | the bot is not in that chat |
| `not enough rights` | it is a member but cannot post there |

### Setting it up

1. **Vercel → Storage → Neon.** The integration is a Marketplace product;
   creating the database adds `DATABASE_URL` to the project automatically.
2. **Nothing.** Authentication is handled by the OIDC token above, and the
   allowed repository comes from `VERCEL_GIT_REPO_OWNER`/`_SLUG`, which Vercel
   sets on every deployment from a connected repository.
3. **Deploy.** `npm run build` ends with `npm run migrate`, which applies
   `db/migrations/*.sql`. With no `DATABASE_URL` it skips and the build still
   succeeds — the history is an addition to the app, not a prerequisite. Once
   there IS a database, a failed migration fails the build, because deploying
   an app whose queries name missing columns is worse.

Until the database is attached, `/history` says so and explains what is
missing.

### Local development

`DATABASE_URL` pointing anywhere other than `*.neon.tech` falls back to
`pg` (a devDependency) instead of Neon's HTTPS driver, so a local Postgres
works:

```bash
createdb ichialgo
DATABASE_URL=postgresql://localhost/ichialgo npm run migrate
DATABASE_URL=postgresql://localhost/ichialgo npm run dev
```

The database tests run against a real PostgreSQL server rather than a mock,
because the things that break — `jsonb_to_recordset` column lists, the
conflict target, `extract(epoch from …)` — only break in Postgres. They skip
themselves when `TEST_DATABASE_URL` is unset:

```bash
TEST_DATABASE_URL=postgresql://localhost/ichialgo npm test
```


## 7. Extending

**Add a pair:** append to `EXTRA_SYMBOLS` in `src/config/pairs.ts`. Nothing else changes.

**Add a provider:** the interface is still there, so the UI needs no changes.
1. Implement `MarketDataProvider` in `providers/MyProvider.ts` (map symbols, map errors to `ProviderError`).
2. Register it in `providers/index.ts` and add `'myprovider'` to `ProviderId`.
3. Add a read-only route for it in `server/api.mjs` (`routes` array).
4. **Create the serverless entry point** re-exporting `_lib/handler.mjs`, and get the SHAPE right:

   | The route your proxy serves | The file Vercel needs |
   |---|---|
   | `/api/<prefix>/something` | `api/<prefix>/[...path].js` |
   | `/api/<prefix>` (bare, params in the query) | `api/<prefix>.js` |

   A `[...path]` catch-all matches `/api/foo/bar` but **not** `/api/foo` — it needs at least one
   segment. Neither mistake fails locally, because Vite pipes every request through the shared
   middleware whatever is in `api/`. `server/api.routes.test.mjs` derives the required shape from
   the route regexes and fails if a route and its file disagree.



**Tune the strategy:** every threshold lives in `src/config/strategy.ts` — band width, re-arm
distance, stop multiple, R target, the Ichimoku agreement threshold. Measure any change against
`fixtures/market/` before trusting it — [§4](#4-strategy)
records what happens otherwise.

---

## 8. Production deployment

```bash
npm run build
npm start          # serves dist/ and the proxy; reads .env
```

`server/index.mjs` is a small Express server that uses the **same** proxy module as `npm run dev`.
Configure it with `PORT` and `HOST` in `.env`. Put HTTPS and authentication (nginx, Caddy, Cloudflare Access, a VPN) in front
before exposing it beyond your machine.

If you use your own reverse proxy instead, copy the **GET-only allowlist** from `server/api.mjs`.
Don't use a catch-all `/v3/` rule.

### Search engines and link previews

The app is a single-page React app, so on its own every URL serves the same
empty `<div id="root">` with the same title. Until this was fixed, a catch-all
rewrite also answered `/robots.txt`, `/sitemap.xml` and every URL that does
not exist with that page and a 200, so search engines saw one empty page at
infinitely many addresses.

```
npm run build
  vite build ──▶ dist/index.html (empty shell)
  prerender:seo (scripts/prerender-seo.mjs), reading src/config/seo.ts
      ├─▶ dist/index.html, strategy.html, history.html, calculator.html, pair/EURUSD.html …
      │     own <title>, description, canonical, Open Graph / Twitter tags,
      │     JSON-LD on the home page, and a static summary + links in #root
      ├─▶ dist/admin.html, 404.html, pair-shell.html   (noindex)
      └─▶ dist/sitemap.xml                            (the 10 indexable pages)
public/robots.txt   allows everything but /admin and /api/, names the sitemap
public/og-image.png 1200 × 630 link-preview image
```

React's `createRoot` replaces the static summary as soon as the app mounts,
so visitors see the live page and a crawler that does not run JavaScript still
reads real text. `useSeo()` in each page keeps the title and tags right as the
visitor moves around without a reload, from the same strings in
`src/config/seo.ts`.

Routing is the same on Vercel (`vercel.json`) and on `npm start`
(`server/index.mjs`): clean URLs serve the page files, any other `/pair/<slug>`
gets the noindex pair shell, the retired routes redirect permanently, and
anything else is a real 404. `server/vercelConfig.test.mjs` fails if a
catch-all rewrite comes back.

**/strategy** is the one long-form page: every rule the scanner trades, in
plain language, with an FAQ that is also published as FAQ structured data.
Its text lives in `src/config/strategyPage.ts` and every number in it is read
from the live config, so changing a setting changes the page on the next
build. `strategyPage.test.ts` fails if the text and the config disagree, or
if it mentions an entry that is switched off.

**After deploying**, add the site to Google Search Console (`www.ichialgo.world`)
and submit `https://www.ichialgo.world/sitemap.xml`. Nothing in the code can do
that step.

### Testing against a mock provider
`TWELVEDATA_REST_URL` overrides the upstream host, for local testing only. Point it at a mock
server that returns Twelve Data-shaped JSON to exercise LOADING, ONLINE, OFFLINE and ERROR states
offline — including credit exhaustion, which is otherwise awkward to reproduce on purpose.
