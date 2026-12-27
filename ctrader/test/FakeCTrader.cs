// Just enough of cTrader's API to run the bot here, on recorded bars.
// Each bar becomes four prices: open, then the side against the trade, then the
// other side, then close. Stops and TP3 fill at their own price, no slippage.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using cAlgo.API.Internals;

namespace cAlgo.API
{
    public enum RunningMode { RealTime, SilentBacktesting }
    public enum TradeType { Buy, Sell }
    public enum RoundingMode { Down }
    public enum AccessRights { None }
    public enum PositionCloseReason { Closed, StopLoss, TakeProfit }
    public static class TimeZones { public const string UTC = "UTC"; }
    [AttributeUsage(AttributeTargets.Class)] public class RobotAttribute : Attribute { public string TimeZone; public AccessRights AccessRights; }
    [AttributeUsage(AttributeTargets.Property)]
    public class ParameterAttribute : Attribute
    {
        public ParameterAttribute(string name) { }
        public string Group; public object DefaultValue, MinValue, MaxValue;
    }
    public class TimeFrame
    {
        public string Name = "test"; public static readonly TimeFrame Minute5 = new(), Minute15 = new(), Minute30 = new(), Hour = new(), Hour4 = new(), Daily = new();
    }
    public class Series<T> { public List<T> Items = new(); public T this[int i] => Items[i]; public T LastValue => Items[^1]; }
    public class Bars
    {
        public Series<DateTime> OpenTimes = new();
        public Series<double> OpenPrices = new(), HighPrices = new(), LowPrices = new(), ClosePrices = new();
        public int Count => OpenTimes.Items.Count;
        public int LoadMoreHistory() => 0;
    }
    public class TradeResult { public bool IsSuccessful = true; public string Error; public Position Position; }
    public class Position
    {
        public int Id; public string Label; public TradeType TradeType;
        public double VolumeInUnits, EntryPrice; public double? StopLoss, TakeProfit;
        public TradeResult ModifyStopLossPrice(double? p) { StopLoss = p; return new TradeResult { Position = this }; }
        public TradeResult ModifyTakeProfitPrice(double? p) { TakeProfit = p; return new TradeResult { Position = this }; }
    }
    public class PositionClosedEventArgs { public Position Position; public PositionCloseReason Reason; }
    public class Positions : IEnumerable<Position>
    {
        public List<Position> Items = new();
        public event Action<PositionClosedEventArgs> Closed;
        public void Raise(PositionClosedEventArgs a) => Closed?.Invoke(a);
        public IEnumerator<Position> GetEnumerator() => Items.GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
    }
    public class HistoricalTrade { public int PositionId; public string Label, SymbolName; public double Pips, VolumeInUnits, NetProfit; }
    public class Asset { public string Name = "USD"; }
    public class Account { public double Balance = 10000; public Asset Asset = new(); }

    public abstract class Robot
    {
        public RunningMode RunningMode; public Symbol Symbol = new(); public string SymbolName; public TimeFrame TimeFrame;
        public Bars Bars = new(); public Positions Positions = new(); public List<HistoricalTrade> History = new(); public Account Account = new();
        public List<string> Log = new(); public bool Stopped;
        private int _id;
        protected virtual void OnStart() { }
        protected virtual void OnBar() { }
        protected virtual void OnTick() { }
        protected virtual void OnStop() { }
        public void Print(string f, params object[] a) => Log.Add(string.Format(System.Globalization.CultureInfo.InvariantCulture, f, a));
        public void Stop() => Stopped = true;

        public TradeResult ExecuteMarketOrder(TradeType type, string symbol, double volume, string label, double? sl, double? tp, string comment)
        {
            var p = new Position { Id = ++_id, Label = label, TradeType = type, VolumeInUnits = volume, EntryPrice = type == TradeType.Buy ? Symbol.Ask : Symbol.Bid };
            Positions.Items.Add(p);
            return new TradeResult { Position = p };
        }
        public TradeResult ClosePosition(Position p, double volume)
        {
            if (volume >= p.VolumeInUnits) throw new Exception("partial close would close everything");
            Book(p, volume, p.TradeType == TradeType.Buy ? Symbol.Bid : Symbol.Ask);
            p.VolumeInUnits -= volume;
            return new TradeResult { Position = p };
        }
        private void Book(Position p, double volume, double price)
        {
            var pips = (p.TradeType == TradeType.Buy ? price - p.EntryPrice : p.EntryPrice - price) / Symbol.PipSize;
            var net = pips * Symbol.PipValue * volume;
            Account.Balance += net;
            History.Add(new HistoricalTrade { PositionId = p.Id, Label = p.Label, SymbolName = SymbolName, Pips = pips, VolumeInUnits = volume, NetProfit = net });
        }

        private void Tick(double bid, double spread)
        {
            Symbol.Bid = bid; Symbol.Ask = bid + spread;
            foreach (var p in Positions.Items.ToList())
            {
                var buy = p.TradeType == TradeType.Buy;
                var exit = buy ? Symbol.Bid : Symbol.Ask;
                var stopped = buy ? exit <= p.StopLoss : exit >= p.StopLoss;
                if (!stopped && !(buy ? exit >= p.TakeProfit : exit <= p.TakeProfit)) continue;
                // On the way to TP3 the price passes TP1 and TP2 first.
                if (!stopped) OnTick();
                Book(p, p.VolumeInUnits, stopped ? p.StopLoss.Value : p.TakeProfit.Value);
                Positions.Items.Remove(p);
                Positions.Raise(new PositionClosedEventArgs { Position = p, Reason = stopped ? PositionCloseReason.StopLoss : PositionCloseReason.TakeProfit });
            }
            OnTick();
        }

        public void Run(IReadOnlyList<cAlgo.Robots.IchialgoBar> bars, int startAt, double spread)
        {
            void Begin(int i)
            {
                Bars.OpenTimes.Items.Add(DateTime.UnixEpoch.AddSeconds(bars[i].Time));
                foreach (var s in new[] { Bars.OpenPrices, Bars.HighPrices, Bars.LowPrices, Bars.ClosePrices }) s.Items.Add(bars[i].Open);
            }
            void Finish(int i)
            {
                Bars.HighPrices.Items[i] = bars[i].High; Bars.LowPrices.Items[i] = bars[i].Low; Bars.ClosePrices.Items[i] = bars[i].Close;
            }
            for (var i = 0; i < startAt; i++) { Begin(i); Finish(i); }
            Begin(startAt);
            Symbol.Bid = bars[startAt].Open; Symbol.Ask = Symbol.Bid + spread;
            OnStart();
            for (var i = startAt; i < bars.Count && !Stopped; i++)
            {
                if (i > startAt)
                {
                    Begin(i);
                    Symbol.Bid = bars[i].Open; Symbol.Ask = Symbol.Bid + spread;
                    OnBar();
                }
                var buy = Positions.Items.Count == 0 || Positions.Items[0].TradeType == TradeType.Buy;
                Tick(bars[i].Open, spread);
                Tick(buy ? bars[i].Low : bars[i].High, spread);
                Tick(buy ? bars[i].High : bars[i].Low, spread);
                Tick(bars[i].Close, spread);
                Finish(i);
            }
            OnStop();
        }
    }
}

namespace cAlgo.API.Internals
{
    public class Symbol
    {
        public double PipSize = 0.0001, PipValue = 0.0001, Bid, Ask, VolumeInUnitsMin = 1000, VolumeInUnitsMax = 1e8; public int Digits = 5;
        public double NormalizeVolumeInUnits(double v, API.RoundingMode m) => Math.Floor(v / 1000 + 1e-9) * 1000;
        public double QuantityToVolumeInUnits(double lots) => lots * 100000;
    }
}
