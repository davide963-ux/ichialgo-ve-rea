// Ichialgo strategy for cTrader. BACKTEST ONLY: it refuses to run on a live chart.
//
//   closed bar ─► IchialgoCore ─► signal ─► filters ─► one position
//                 (the rules)               (quiet hours,   │
//                                            gap, max stop) ▼
//                                  TP1: close 1/3, TP2: close 1/3, TP3: the rest
//                                  +10 pips: stop moves to entry +1
//
// IchialgoCore is a port of src/services/strategy/ichimokuSystem.ts and must
// stay identical to it. ctrader/test compares the two, signal by signal.
using System;
using System.Collections.Generic;
using System.Linq;
using cAlgo.API;
using cAlgo.API.Internals;

namespace cAlgo.Robots
{
    [Robot(TimeZone = TimeZones.UTC, AccessRights = AccessRights.None)]
    public class IchialgoBacktest : Robot
    {
        [Parameter("Breakout entries", Group = "Strategy", DefaultValue = true)]
        public bool UseBreakout { get; set; }

        [Parameter("Pullback entries", Group = "Strategy", DefaultValue = true)]
        public bool UsePullback { get; set; }

        [Parameter("Min stop (pips)", Group = "Strategy", DefaultValue = 10, MinValue = 0)]
        public double MinStopPips { get; set; }

        [Parameter("Break-even at (pips, 0 = off)", Group = "Strategy", DefaultValue = 10, MinValue = 0)]
        public double BreakEvenAtPips { get; set; }

        [Parameter("Break-even locks (pips)", Group = "Strategy", DefaultValue = 1, MinValue = 0)]
        public double BreakEvenLockPips { get; set; }

        [Parameter("Pause after a stop (minutes)", Group = "Strategy", DefaultValue = 60, MinValue = 0)]
        public int CooldownMinutes { get; set; }

        [Parameter("Skip 15:00-18:00 New York", Group = "Filters", DefaultValue = true)]
        public bool UseQuietHours { get; set; }

        [Parameter("Max stop (pips, 0 = off)", Group = "Filters", DefaultValue = 0, MinValue = 0)]
        public double MaxStopPips { get; set; }

        [Parameter("Max distance from entry (pips)", Group = "Filters", DefaultValue = 3, MinValue = 0.1)]
        public double MaxGapPips { get; set; }

        [Parameter("Risk per trade (%)", Group = "Size", DefaultValue = 1, MinValue = 0.01, MaxValue = 10)]
        public double RiskPercent { get; set; }

        [Parameter("Fixed lots (0 = use risk %)", Group = "Size", DefaultValue = 0, MinValue = 0)]
        public double FixedLots { get; set; }

        private const string TradeLabel = "Ichialgo";

        /// <summary>What the bot has to remember about one trade.</summary>
        private class BotTrade
        {
            public int PositionId;
            public IchialgoSignal Signal;
            public double Volume;
            public double Slice;        // a third, or 0 when the size cannot be split
            public int TargetsHit;
            public bool MovedToBreakEven;
            public string Result;       // tp1, tp2, tp3, be, sl, other; null while open
            public double LevelPips;    // distance to the furthest level reached
        }

        private readonly List<BotTrade> _trades = new List<BotTrade>();
        private BotTrade _open;
        private IchialgoCore _core;
        private DateTime _lastBar = DateTime.MinValue;
        private TimeSpan _barLength;
        private TimeZoneInfo _newYork;
        private bool _warnedNoSplit;
        private int _signals, _skippedQuiet, _skippedOpen, _skippedGap, _skippedStop, _skippedSize;

        protected override void OnStart()
        {
            if (RunningMode == RunningMode.RealTime)
            {
                Print("Ichialgo: this bot is for backtesting only. Stopping, nothing was traded.");
                Stop();
                return;
            }
            if (!TryBarLength(out _barLength))
            {
                Print("Ichialgo: use a 5, 15 or 30 minute, 1 hour, 4 hour or daily chart. Stopping.");
                Stop();
                return;
            }
            _newYork = NewYork();

            for (var i = 0; i < 5 && Bars.Count < 300; i++)
                if (Bars.LoadMoreHistory() == 0) break;

            _core = new IchialgoCore(Symbol.PipSize)
            {
                UseBreakout = UseBreakout,
                UsePullback = UsePullback,
                MinStopPips = MinStopPips,
                BreakEvenAtPips = BreakEvenAtPips,
                BreakEvenLockPips = BreakEvenLockPips,
                CooldownMinutes = CooldownMinutes,
                // Bars from before the test feed the indicators and nothing else.
                TradeFrom = Seconds(Bars.OpenTimes.LastValue)
            };
            Positions.Closed += OnClosed;
            FeedClosedBars();
            Print("Ichialgo: {0} {1}, {2} earlier bars loaded (78 are needed before the first signal).",
                SymbolName, TimeFrame.Name, Bars.Count - 1);
        }

        protected override void OnBar()
        {
            if (_core != null) FeedClosedBars();
        }

        protected override void OnTick()
        {
            if (_open != null) Manage(_open);
        }

        /// <summary>Give the core every closed bar it has not seen, oldest first.</summary>
        private void FeedClosedBars()
        {
            var newest = Bars.Count - 2;            // the last one is still forming
            var first = newest;
            while (first >= 0 && Bars.OpenTimes[first] > _lastBar) first--;

            for (var i = first + 1; i <= newest; i++)
            {
                _lastBar = Bars.OpenTimes[i];
                var signal = _core.OnBar(new IchialgoBar(Seconds(_lastBar),
                    Bars.OpenPrices[i], Bars.HighPrices[i], Bars.LowPrices[i], Bars.ClosePrices[i]));
                // Only the bar that has just closed can still be traded.
                if (signal != null && i == newest) TryOpen(signal, _lastBar + _barLength);
            }
        }

        private void TryOpen(IchialgoSignal s, DateTime closedAt)
        {
            _signals++;
            if (UseQuietHours && IsQuiet(closedAt)) { _skippedQuiet++; return; }
            if (_open != null) { _skippedOpen++; return; }

            s.RoundTo(Symbol.Digits);
            var stopPips = Math.Abs(s.Entry - s.Stop) / Symbol.PipSize;
            if (MaxStopPips > 0 && stopPips > MaxStopPips) { _skippedStop++; return; }

            var price = s.Long ? Symbol.Ask : Symbol.Bid;
            if (Math.Abs(price - s.Entry) / Symbol.PipSize > MaxGapPips) { _skippedGap++; return; }

            var volume = VolumeFor(stopPips);
            if (volume <= 0) { _skippedSize++; return; }

            var type = s.Long ? TradeType.Buy : TradeType.Sell;
            var slPips = Math.Round(Math.Abs(price - s.Stop) / Symbol.PipSize, 1);
            var tpPips = Math.Round(Math.Abs(s.Targets[2] - price) / Symbol.PipSize, 1);
            var result = ExecuteMarketOrder(type, SymbolName, volume, TradeLabel, slPips, tpPips, s.Kind);
            if (!result.IsSuccessful)
            {
                Print("Ichialgo: order refused: {0}", result.Error);
                _skippedSize++;
                return;
            }

            // The signal's own prices, not distances from wherever the order filled.
            var position = result.Position;
            position.ModifyStopLossPrice(s.Stop);
            position.ModifyTakeProfitPrice(s.Targets[2]);

            var slice = Symbol.NormalizeVolumeInUnits(position.VolumeInUnits / 3, RoundingMode.Down);
            var canSplit = slice >= Symbol.VolumeInUnitsMin && position.VolumeInUnits - 2 * slice >= Symbol.VolumeInUnitsMin;
            if (!canSplit && !_warnedNoSplit)
            {
                _warnedNoSplit = true;
                Print("Ichialgo: size too small to split in three, so it runs whole to TP3. Use a bigger balance or lot size.");
            }

            _open = new BotTrade
            {
                PositionId = position.Id,
                Signal = s,
                Volume = position.VolumeInUnits,
                Slice = canSplit ? slice : 0
            };
            _trades.Add(_open);
            Print("Ichialgo: {0} {1} at {2}, stop {3}, targets {4} / {5} / {6}",
                s.Long ? "BUY" : "SELL", s.Kind, position.EntryPrice, s.Stop, s.Targets[0], s.Targets[1], s.Targets[2]);
        }

        /// <summary>TP1, TP2 and break-even. The stop and TP3 sit with the broker.</summary>
        private void Manage(BotTrade t)
        {
            var position = Positions.FirstOrDefault(p => p.Id == t.PositionId);
            if (position == null) return;
            var s = t.Signal;
            var price = s.Long ? Symbol.Bid : Symbol.Ask;   // the side it would close at

            while (t.TargetsHit < 2 && Reached(s.Long, price, s.Targets[t.TargetsHit]))
            {
                if (t.Slice > 0 && !ClosePosition(position, t.Slice).IsSuccessful) break;
                t.TargetsHit++;
            }

            if (!t.MovedToBreakEven && s.HasBreakEven && Reached(s.Long, price, s.BreakEvenTrigger))
                t.MovedToBreakEven = position.ModifyStopLossPrice(s.BreakEvenStop).IsSuccessful;
        }

        private void OnClosed(PositionClosedEventArgs args)
        {
            if (_open == null || args.Position.Id != _open.PositionId) return;
            var t = _open;
            _open = null;
            var s = t.Signal;

            if (args.Reason == PositionCloseReason.TakeProfit) t.TargetsHit = 3;
            double level;
            if (t.TargetsHit > 0)
            {
                t.Result = "tp" + t.TargetsHit;
                level = s.Targets[t.TargetsHit - 1];
            }
            else if (args.Reason == PositionCloseReason.StopLoss)
            {
                t.Result = t.MovedToBreakEven ? "be" : "sl";
                level = t.MovedToBreakEven ? s.BreakEvenStop : s.Stop;
            }
            else
            {
                t.Result = "other";
                level = s.Entry;
            }
            t.LevelPips = (s.Long ? level - s.Entry : s.Entry - level) / Symbol.PipSize;
        }

        protected override void OnStop()
        {
            if (_core == null) return;
            var closed = _trades.Where(t => t.Result != null).ToList();
            var real = 0.0;
            var money = 0.0;
            var deals = History.Where(h => h.Label == TradeLabel && h.SymbolName == SymbolName).ToLookup(h => h.PositionId);
            foreach (var t in closed)
                foreach (var deal in deals[t.PositionId])
                {
                    real += deal.Pips * deal.VolumeInUnits / t.Volume;
                    money += deal.NetProfit;
                }

            Print("===== ICHIALGO RESULT: {0} {1} =====", SymbolName, TimeFrame.Name);
            Print("Trades {0}: TP3 {1}, TP2 {2}, TP1 {3}, break-even {4}, stop {5}, other {6}, still open {7}",
                closed.Count, Count("tp3"), Count("tp2"), Count("tp1"), Count("be"), Count("sl"), Count("other"),
                _trades.Count - closed.Count);
            Print("REAL pips (thirds closed at each target, after spread): {0:F1}", real);
            Print("WEBSITE pips (whole trade credited to its furthest target, no spread): {0:F1}", closed.Sum(t => t.LevelPips));
            Print("Profit after commission and swap: {0:F2} {1}", money, Account.Asset.Name);
            Print("Signals {0}, not traded: quiet hours {1}, trade already open {2}, price moved {3}, stop too wide {4}, size {5}",
                _signals, _skippedQuiet, _skippedOpen, _skippedGap, _skippedStop, _skippedSize);
        }

        private int Count(string result)
        {
            return _trades.Count(t => t.Result == result);
        }

        private double VolumeFor(double stopPips)
        {
            var volume = FixedLots > 0
                ? Symbol.QuantityToVolumeInUnits(FixedLots)
                : Account.Balance * RiskPercent / 100 / (stopPips * Symbol.PipValue);
            volume = Symbol.NormalizeVolumeInUnits(Math.Min(volume, Symbol.VolumeInUnitsMax), RoundingMode.Down);
            return volume < Symbol.VolumeInUnitsMin ? 0 : volume;
        }

        private static bool Reached(bool isLong, double price, double level)
        {
            return isLong ? price >= level : price <= level;
        }

        private bool IsQuiet(DateTime utc)
        {
            var hour = TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(utc, DateTimeKind.Utc), _newYork).TimeOfDay.TotalHours;
            return hour >= 15 && hour < 18;
        }

        private static TimeZoneInfo NewYork()
        {
            // The Windows name and the Linux one, for the desktop and the cloud.
            try { return TimeZoneInfo.FindSystemTimeZoneById("Eastern Standard Time"); }
            catch (TimeZoneNotFoundException) { return TimeZoneInfo.FindSystemTimeZoneById("America/New_York"); }
        }

        private bool TryBarLength(out TimeSpan length)
        {
            var minutes = TimeFrame == TimeFrame.Minute5 ? 5
                : TimeFrame == TimeFrame.Minute15 ? 15
                : TimeFrame == TimeFrame.Minute30 ? 30
                : TimeFrame == TimeFrame.Hour ? 60
                : TimeFrame == TimeFrame.Hour4 ? 240
                : TimeFrame == TimeFrame.Daily ? 1440 : 0;
            length = TimeSpan.FromMinutes(minutes);
            return minutes > 0;
        }

        private static long Seconds(DateTime utc)
        {
            return (long)(utc - new DateTime(1970, 1, 1)).TotalSeconds;
        }
    }

    public struct IchialgoBar
    {
        public readonly long Time;
        public readonly double Open, High, Low, Close;

        public IchialgoBar(long time, double open, double high, double low, double close)
        {
            Time = time; Open = open; High = high; Low = low; Close = close;
        }
    }

    public class IchialgoSignal
    {
        public long BarTime;
        public bool Long;
        public string Kind;             // "breakout" or "pullback"
        public double Entry, Stop;
        public double[] Targets;        // 1x, 2x and 3x the risk
        public bool HasBreakEven;
        public double BreakEvenTrigger, BreakEvenStop;

        public IchialgoSignal Copy()
        {
            return (IchialgoSignal)MemberwiseClone();
        }

        /// <summary>To prices the broker can quote, as the website does before publishing.</summary>
        public void RoundTo(int digits)
        {
            Entry = Math.Round(Entry, digits);
            Stop = Math.Round(Stop, digits);
            Targets = Targets.Select(t => Math.Round(t, digits)).ToArray();
            BreakEvenTrigger = Math.Round(BreakEvenTrigger, digits);
            BreakEvenStop = Math.Round(BreakEvenStop, digits);
        }
    }

    /// <summary>
    /// The website's detector, one closed bar at a time.
    ///
    /// It follows its own trade on the bars, exactly as the website does, and
    /// gives no new signal for the pair until that trade is over. Nothing here
    /// knows about spread, orders or the account.
    /// </summary>
    public class IchialgoCore
    {
        private const int TenkanPeriod = 9, KijunPeriod = 26, SenkouBPeriod = 52, Shift = 26, RangePeriod = 26;
        private const int TwistWithinBars = 52, ConfirmWithinBars = 26;
        private const double StopBuffer = 0.1;
        private const int Above = 1, Inside = 0, Below = -1;

        public bool UseBreakout = true, UsePullback = true;
        public double MinStopPips = 10, BreakEvenAtPips = 10, BreakEvenLockPips = 1;
        public int CooldownMinutes = 60;
        public long TradeFrom = long.MinValue;

        /// <summary>Set when the followed trade ends: signal bar, closing bar, result. For the comparison test.</summary>
        public Action<long, long, string> TradeEnded;

        private class Setup
        {
            public bool Breakout, Long, SameBar;
            public int At;
        }

        private readonly double _pip;
        private readonly List<IchialgoBar> _bars = new List<IchialgoBar>();
        private readonly List<double> _tenkan = new List<double>(), _kijun = new List<double>();
        private readonly List<double> _spanA = new List<double>(), _spanB = new List<double>();

        private Setup _pending;
        private int? _prevSide;
        private long? _pausedUntil;

        private IchialgoSignal _held;
        private double _heldStop;
        private bool _heldAtBreakEven;
        private int _heldFilled;

        public IchialgoCore(double pip)
        {
            _pip = pip;
        }

        public IchialgoSignal OnBar(IchialgoBar bar)
        {
            _bars.Add(bar);
            var i = _bars.Count - 1;
            _tenkan.Add(Middle(i, TenkanPeriod));
            _kijun.Add(Middle(i, KijunPeriod));
            _spanA.Add((_tenkan[i] + _kijun[i]) / 2);
            _spanB.Add(Middle(i, SenkouBPeriod));

            // The cloud over this bar was drawn 26 bars ago.
            if (i < Shift || double.IsNaN(_spanB[i - Shift])) return null;
            var a = _spanA[i - Shift];
            var b = _spanB[i - Shift];
            var kijun = _kijun[i];
            var tenkan = _tenkan[i];
            double hi, lo;
            Extremes(i, RangePeriod, out hi, out lo);
            var range = hi - lo;
            if (range <= 0) return null;

            var side = bar.Close > Math.Max(a, b) ? Above : bar.Close < Math.Min(a, b) ? Below : Inside;
            var isLong = side == Above;
            var clear = side != Inside;

            if (bar.Time < TradeFrom)
            {
                _prevSide = side;
                return null;
            }

            // A running trade holds the pair: nothing arms and nothing fires.
            if (_held != null)
            {
                FollowHeld(bar);
                if (_held != null)
                {
                    _prevSide = side;
                    return null;
                }
            }

            // A close that crosses out of the cloud arms the breakout.
            if (UseBreakout && _prevSide.HasValue && side != _prevSide.Value && clear)
                _pending = new Setup { Breakout = true, Long = isLong, At = i };
            _prevSide = side;

            // Drop a setup whose own conditions have gone.
            if (_pending != null)
            {
                var stillClear = side == (_pending.Long ? Above : Below);
                var limit = _pending.Breakout ? TwistWithinBars : ConfirmWithinBars;
                if (!stillClear || i - _pending.At > limit) _pending = null;
                else if (!_pending.Breakout && !PullbackHolds(side, _pending.Long, tenkan, kijun)) _pending = null;
            }
            if (!clear) return null;

            var back = _bars[i - Shift].Close;
            var chikou = isLong ? bar.Close > back : bar.Close < back;

            // Breakout: the cloud drawn ahead turns the trade's way.
            if (_pending != null && _pending.Breakout && _pending.Long == isLong)
            {
                var twisted = isLong ? _spanA[i] > _spanB[i] : _spanA[i] < _spanB[i];
                if (twisted && chikou)
                {
                    var farEdge = isLong ? Math.Min(a, b) : Math.Max(a, b);
                    var opened = Open(bar, isLong, "breakout", farEdge, range);
                    if (opened != null) return opened;
                }
            }

            // Pullback: price touches Tenkan or Kijun, then closes back through Kijun.
            if (UsePullback && PullbackHolds(side, isLong, tenkan, kijun))
            {
                var touched = isLong ? bar.Low <= kijun || bar.Low <= tenkan : bar.High >= kijun || bar.High >= tenkan;
                var breakoutWaits = _pending != null && _pending.Breakout;

                if (touched && !breakoutWaits && !(_pending != null && _pending.Long == isLong))
                    _pending = new Setup { Long = isLong, At = i, SameBar = true };

                if (_pending != null && !_pending.Breakout && _pending.Long == isLong && (i > _pending.At || _pending.SameBar))
                {
                    var closedThrough = isLong ? bar.Close > kijun : bar.Close < kijun;
                    var candleAgrees = isLong ? bar.Close > bar.Open : bar.Close < bar.Open;
                    if (closedThrough && candleAgrees && chikou)
                    {
                        var opened = Open(bar, isLong, "pullback", kijun, range);
                        if (opened != null) return opened;
                    }
                }

                if (touched && !breakoutWaits)
                    _pending = new Setup { Long = isLong, At = i };
            }
            return null;
        }

        private static bool PullbackHolds(int side, bool isLong, double tenkan, double kijun)
        {
            return isLong ? side == Above && tenkan > kijun : side == Below && tenkan < kijun;
        }

        private IchialgoSignal Open(IchialgoBar bar, bool isLong, string kind, double level, double range)
        {
            if (_pausedUntil.HasValue && bar.Time < _pausedUntil.Value) return null;

            var buffer = range * StopBuffer;
            var stop = isLong ? level - buffer : level + buffer;
            var entry = bar.Close;
            var risk = Math.Abs(entry - stop);
            if (risk <= 0) return null;
            if (MinStopPips > 0 && risk / _pip < MinStopPips) return null;

            var signal = new IchialgoSignal
            {
                BarTime = bar.Time,
                Long = isLong,
                Kind = kind,
                Entry = entry,
                Stop = stop,
                Targets = new[] { 1, 2, 3 }.Select(m => isLong ? entry + risk * m : entry - risk * m).ToArray(),
                HasBreakEven = BreakEvenAtPips > 0,
                BreakEvenTrigger = isLong ? entry + BreakEvenAtPips * _pip : entry - BreakEvenAtPips * _pip,
                BreakEvenStop = isLong ? entry + BreakEvenLockPips * _pip : entry - BreakEvenLockPips * _pip
            };
            // A separate copy: the caller rounds the one it is given.
            _held = signal.Copy();
            _heldStop = stop;
            _heldAtBreakEven = false;
            _heldFilled = 0;
            _pending = null;
            return signal;
        }

        /// <summary>One bar of the followed trade. If a bar holds both the stop and a target, the stop wins.</summary>
        private void FollowHeld(IchialgoBar bar)
        {
            var s = _held;
            if (s.Long ? bar.Low <= _heldStop : bar.High >= _heldStop)
            {
                if (_heldFilled == 0 && !_heldAtBreakEven && CooldownMinutes > 0)
                    _pausedUntil = bar.Time + CooldownMinutes * 60L;
                End(bar, _heldFilled > 0 ? "tp" + _heldFilled : _heldAtBreakEven ? "be" : "sl");
                return;
            }

            var before = _heldFilled;
            while (_heldFilled < s.Targets.Length && (s.Long ? bar.High >= s.Targets[_heldFilled] : bar.Low <= s.Targets[_heldFilled]))
                _heldFilled++;
            if (_heldFilled > before)
            {
                if (_heldFilled == s.Targets.Length) End(bar, "tp" + _heldFilled);
                return;     // the stop does not move on a bar that filled a target
            }

            if (!_heldAtBreakEven && s.HasBreakEven && (s.Long ? bar.High >= s.BreakEvenTrigger : bar.Low <= s.BreakEvenTrigger))
            {
                _heldStop = s.BreakEvenStop;
                _heldAtBreakEven = true;
            }
        }

        private void End(IchialgoBar bar, string result)
        {
            var started = _held.BarTime;
            _held = null;
            if (TradeEnded != null) TradeEnded(started, bar.Time, result);
        }

        private double Middle(int i, int period)
        {
            if (i < period - 1) return double.NaN;
            double hi, lo;
            Extremes(i, period, out hi, out lo);
            return (hi + lo) / 2;
        }

        private void Extremes(int i, int period, out double hi, out double lo)
        {
            hi = double.NegativeInfinity;
            lo = double.PositiveInfinity;
            for (var j = i - period + 1; j <= i; j++)
            {
                if (_bars[j].High > hi) hi = _bars[j].High;
                if (_bars[j].Low < lo) lo = _bars[j].Low;
            }
        }
    }
}
