# Ichialgo for cTrader (backtest only)

`IchialgoBacktest.cs` is the website's strategy as a cBot, for cTrader's backtester. It stops itself
on a live chart. `IchialgoCore` inside it is a port of `src/services/strategy/ichimokuSystem.ts`:
**change one and you must change the other**, then prove they still agree:

    npm run bundle:strategy && node ctrader/test/compare.mjs      # needs the .NET 8 SDK

`server/ctraderBot.test.mjs` fails in the normal test run when the settings drift apart.

What still differs from the live site: the broker's own candles (Twelve Data also has weekend bars),
entry at the first price after the bar instead of up to five minutes later, and no manual closes or
freezes. A live trade also expires after 300 bars; here it runs until its stop or target.
