// dotnet run -- core  <bars.csv> <pip>            the bot's signals and results, one per line
// dotnet run -- robot <bars.csv> <pip> <spread>   the whole bot on the fake cTrader
using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using cAlgo.API;
using cAlgo.Robots;

var inv = CultureInfo.InvariantCulture;
var bars = File.ReadLines(args[1]).Skip(1).Select(l => l.Split(',')).Select(c =>
    new IchialgoBar(long.Parse(c[0]), double.Parse(c[1], inv), double.Parse(c[2], inv), double.Parse(c[3], inv), double.Parse(c[4], inv))).ToList();
var pip = double.Parse(args[2], inv);

if (args[0] == "core")
{
    var core = new IchialgoCore(pip);
    core.TradeEnded = (from, to, result) => Console.WriteLine($"end {from} {to} {result}");
    foreach (var b in bars)
    {
        var s = core.OnBar(b);
        if (s == null) continue;
        var n = new[] { s.Entry, s.Stop }.Concat(s.Targets).Append(s.BreakEvenTrigger).Append(s.BreakEvenStop);
        Console.WriteLine($"signal {s.BarTime} {(s.Long ? "LONG" : "SHORT")} {s.Kind} {string.Join(" ", n.Select(v => BitConverter.DoubleToInt64Bits(v).ToString("x16")))}");
    }
    return;
}

var bot = new IchialgoBacktest { RunningMode = args.Contains("live") ? RunningMode.RealTime : RunningMode.SilentBacktesting, SymbolName = Path.GetFileName(args[1])[..6], TimeFrame = TimeFrame.Hour };
foreach (var p in typeof(IchialgoBacktest).GetProperties())
{
    var a = p.GetCustomAttribute<ParameterAttribute>();
    if (a?.DefaultValue != null) p.SetValue(bot, Convert.ChangeType(a.DefaultValue, p.PropertyType));
}
bot.Symbol.PipSize = pip;
bot.Symbol.PipValue = pip > 0.001 ? pip / 150 : pip;
bot.Symbol.Digits = pip > 0.001 ? 3 : 5;
bot.Run(bars, 300, double.Parse(args[3], inv) * pip);
foreach (var l in bot.Log) Console.WriteLine(l);
