# Ichialgo MT5 Expert Advisor

Mirrors the signals from `ichialgo.world` into MetaTrader 5.

It is a **follower**. It does not compute Ichimoku, decide what a signal is,
or apply the one-trade-per-pair rule or the hour-long cooldown after a stop.
All of that happens on the server, and a signal that breaks those rules never
reaches the terminal. The EA's only job is to make the account look like the
feed.

## Install

1. Copy `Ichialgo.mq5` into `MQL5/Experts/` in your terminal's data folder
   (File → Open Data Folder).
2. In MetaEditor, open it and press F7 to compile.
3. **Tools → Options → Expert Advisors** → tick *Allow WebRequest for listed
   URL* and add exactly:

   ```
   https://www.ichialgo.world
   ```

   Without this every request fails with error 4014. The EA says so once in
   the log and refuses to trade rather than running blind.
4. Drag it onto any one chart. **One chart only** — it manages every pair
   from wherever it runs, and a second instance would double every trade.

## Inputs

| Input | Meaning |
|---|---|
| `ApiKey` | Your key. Without it the feed returns 401. |
| `RiskPercent` | Risk per trade as a percentage of balance. Lots are derived from the stop distance, so every trade risks the same money. |
| `MaxSlipPips` | Skip a signal if price has already moved this far from the published entry, in either direction. |
| `PollSeconds` | How often to read the feed. 30 is sensible; below 10 is clamped. |
| `Magic` | Must be unique to this EA on the account. |
| `SymbolSuffix` | Leave blank to auto-detect. Set it (`.a`, `m`, `-ECN`) only if detection picks the wrong symbol. |
| `AllowTrading` | **Off by default.** Leave it off until the log shows the trades you expect. |

## Run it dry first

With `AllowTrading = false` the EA does everything except place orders, and
logs each decision:

```
Ichialgo DRY RUN: would SELL 0.42 EURUSD at 1.08530, stop 1.08645, tp 1.08186
Ichialgo: AUDUSD skipped — price is 5.3 pips from the 0.66442 entry (limit 3.0)
```

Watch that for a session before turning it on.

## How it holds a trade

One position per signal. The **stop and a take-profit at the final target sit
on the broker**; the first two targets are taken off by the EA as partial
closes.

That split is deliberate: if the terminal, the VPS or the connection dies, the
broker still holds a protected position that exits at TP3 on its own. Only the
TP1 and TP2 partials need the EA running. It also works on a netting account,
where three separate positions on one symbol are not possible.

```
         ┌──────────── on the broker, survives everything ────────────┐
entry ───┼──────── TP1 ──────── TP2 ──────── TP3                      │
         │          ↑            ↑            ↑                       │
        stop     EA closes    EA closes   broker TP                   │
                  1/3          1/3         closes the rest            │
```

## Things that will bite

**Scaling needs at least three minimum lots.** With a 0.01 minimum and a 0.01
step, closing thirds needs 0.03. At 1% risk, a wide stop on a small balance
computes below that — roughly under $1,500 for a 50-pip stop. The EA says so
and runs that trade whole to the final target rather than failing its partials
quietly.

**A failed poll changes nothing.** "The signal vanished from the feed" means
close the position, and an HTTP error produces the same empty shape as a quiet
feed. The EA returns before reconciling on any failure, so a website hiccup
cannot close your book.

**A lost comment no longer loses the trade (1.01).** Some brokers blank a
position's comment after a partial close. The EA then reads the signal from the
order that opened the position. If that is gone too, it warns once and leaves
the position for you to close by hand.

**It cannot be backtested.** `WebRequest` does not work in the Strategy
Tester. Forward on demo is the only way to test it, which is honest for
something whose input is a live web service.

**You will not get the published entry price.** A signal is priced at a bar's
close, detected about a minute later, and polled up to `PollSeconds` after
that. `MaxSlipPips` is the control for how much of that gap you will accept.
