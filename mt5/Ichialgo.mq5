//+------------------------------------------------------------------+
//|  Ichialgo.mq5 - mirrors the ichialgo.world signal feed into MT5.  |
//+------------------------------------------------------------------+
//
//  WHAT THIS IS, AND WHAT IT IS NOT
//  -------------------------------
//  It is a MIRROR. It does not compute Ichimoku, it does not decide what a
//  signal is, and it does not apply the one-trade-per-pair rule or the
//  hour-long cooldown after a stop - all of that happens on the server, and
//  a signal that breaks those rules never reaches this file. Duplicating
//  any of it here would create a second place for the rules to live and a
//  guaranteed way for the account and the published statistics to disagree.
//
//  The server is the single source of truth. This reads /api/ea every
//  PollSeconds and makes the terminal look like what it says.
//
//  BEFORE IT WILL DO ANYTHING
//  --------------------------
//  Tools -> Options -> Expert Advisors -> tick "Allow WebRequest for listed
//  URL" and add:   https://www.ichialgo.world
//  Without that every request fails with error 4014 and the EA refuses to
//  trade rather than running blind. It says so once, loudly, in the log.
//
//  WHY OnTimer AND NOT OnTick
//  --------------------------
//  WebRequest is synchronous. Called from OnTick it would block the
//  terminal's thread on every incoming quote. It also does not work in the
//  Strategy Tester at all, so this EA can only be tested forward on a demo
//  account - which is the honest way to test something whose input is a
//  live web service anyway.
//
//  POSITION MODEL
//  --------------
//  ONE position per signal, with the stop AND a take-profit at the final
//  target sitting on the broker, and the first two targets taken off by
//  this EA as partial closes. That is a deliberate split: if the terminal,
//  the VPS or the connection dies, the broker still holds a protected
//  position that exits at TP3 on its own. Only the TP1 and TP2 partials
//  need this EA alive. It also works on a netting account, where three
//  separate positions on one symbol are not possible.
//
#property copyright "ichialgo.world"
#property link      "https://www.ichialgo.world"
#property version   "1.01"
#property description "Mirrors the ichialgo.world Ichimoku signal feed. Read-only follower: all strategy decisions are made server-side."

#include <Trade\Trade.mqh>

//--- inputs ---------------------------------------------------------------
input string  InpApiUrl        = "https://www.ichialgo.world/api/ea"; // Feed URL (must be whitelisted)
input string  InpApiKey        = "";          // Your key (EA_TOKENS)
input double  InpRiskPercent   = 1.0;         // Risk per trade, % of balance
input double  InpMaxSlipPips   = 3.0;         // Skip if price has moved this far past the published entry
input int     InpPollSeconds   = 30;          // Seconds between polls
input int     InpDeviation     = 20;          // Max price deviation, points
input long    InpMagic         = 20261203;    // Magic number - must be unique to this EA
input string  InpSymbolSuffix  = "";          // Broker suffix, e.g. ".a" - blank = auto-detect
input bool    InpAllowTrading  = false;       // Master switch. Leave off until the log looks right.
input bool    InpForgetSignals = false;      // ONE-SHOT: forget which signals were acted on, then set back to false

//--- state ----------------------------------------------------------------
CTrade  trade;
bool    gWhitelistWarned = false;
int     gPollFailures    = 0;
/** Why this EA is refusing to work, or "" when it is fine. */
string  gHalt            = "";
int     gHaltReminders   = 0;

/**
 * Signals whose skip has already been logged.
 *
 * Only the LOG is suppressed. The signal itself is re-examined on every
 * poll, because a skip is a statement about this moment and not about the
 * trade: price that ran four pips past the entry can come back to it, and
 * when it does the published stop and targets still apply, so the trade is
 * exactly the one that was advertised.
 */
string  gSkipLogged[];

bool SkipAlreadyLogged(const string tag)
  {
   for(int i = 0; i < ArraySize(gSkipLogged); i++)
      if(gSkipLogged[i] == tag)
         return(true);
   return(false);
  }

void MarkSkipLogged(const string tag)
  {
   int n = ArraySize(gSkipLogged);
   ArrayResize(gSkipLogged, n + 1);
   gSkipLogged[n] = tag;
  }

//+------------------------------------------------------------------+
//| One signal, as the feed describes it.                            |
//+------------------------------------------------------------------+
struct Signal
  {
   string            id;
   string            pair;      // six letters, no slash, no broker suffix
   long              bar;       // the signal bar's open time - our identity key
   bool              isBuy;
   double            entry;
   double            sl;
   double            tp[3];
   int               tpCount;
   double            beStop;
   int               hit;       // targets the server has recorded as banked
   bool              be;        // the server has recorded the break-even move
  };

/**
 * Prototypes.
 *
 * MQL5 compiles the whole file, so these are not strictly required - but
 * this file cannot be compiled where it is written, and a forward
 * declaration costs nothing against the chance that one of these call
 * sites, several hundred lines above the definition, is rejected.
 */
void   Poll();
ulong  FindPosition(const string sym, const string tag);
string ScaleKey(const string tag, const string sym);

/**
 * Forget which signals have been acted on.
 *
 * WHY THIS EXISTS AT ALL
 * An earlier version wrote a signal off when it was skipped for slippage,
 * so a trade whose price came back to the entry was never taken. Fixing
 * that is not enough on a terminal that already holds those markers: they
 * are indistinguishable from "this position opened and finished", so the
 * EA cannot clear them on its own without risking a re-entry.
 *
 * WHAT IT WILL NOT TOUCH
 * A marker whose position is STILL OPEN. Clearing one of those would lose
 * the scale-out count and close a third of the position twice. Those are
 * kept and named in the log, so nothing disappears silently.
 *
 * THE ONE RISK, STATED
 * A trade the broker stopped out in the last few minutes is still listed
 * by the server, and forgetting it means it can be entered again. Run this
 * with Algo Trading OFF and nothing freshly closed, which is exactly what
 * doing it by hand required - this only saves the hunting.
 */
void ForgetSignals()
  {
   int removed = 0, kept = 0;
   for(int i = GlobalVariablesTotal() - 1; i >= 0; i--)
     {
      string name = GlobalVariableName(i);
      if(StringFind(name, "IA_") != 0)
         continue;
      int bar = StringFind(name, "_IA|");
      if(bar < 0)
         continue;
      string sym = StringSubstr(name, 3, bar - 3);
      string tag = StringSubstr(name, bar + 1);
      if(FindPosition(sym, tag) != 0)
        {
         PrintFormat("Ichialgo: keeping %s - its position is still open.", name);
         kept++;
         continue;
        }
      GlobalVariableDel(name);
      removed++;
     }
   PrintFormat("Ichialgo: forgot %d signal marker(s), kept %d with open positions.", removed, kept);
   Print("Ichialgo: set ForgetSignals back to false now, or it runs again on every reload.");
   Alert("Ichialgo: signal memory cleared. Set ForgetSignals back to false.");
  }

//+------------------------------------------------------------------+
//| OnInit                                                           |
//+------------------------------------------------------------------+
int OnInit()
  {
   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpDeviation);
   trade.SetAsyncMode(false);

   /**
    * A BAD INPUT HALTS THIS EA. IT DOES NOT UNLOAD IT.
    *
    * Returning INIT_FAILED makes the terminal REMOVE the expert from the
    * chart, so every typo costs a re-attach: fix the input, drag it back
    * on, discover the next thing, drag it back on again. That is a miserable
    * loop and it is the first thing anyone setting this up will hit.
    *
    * So a bad input leaves the EA loaded and halted instead. It says what is
    * wrong, it trades nothing, and the fix is Properties -> Inputs -> OK,
    * which re-runs OnInit in place.
    */
   gHalt = "";
   gHaltReminders = 0;
   if(StringLen(InpApiKey) == 0)
      gHalt = "no API key set. Right-click the chart -> Expert Advisors -> Properties -> Inputs,"
              + " DOUBLE-CLICK the Value box next to ApiKey, paste the key, press Enter, then OK.";
   else if(InpRiskPercent <= 0.0 || InpRiskPercent > 10.0)
      gHalt = "RiskPercent must be above 0 and no more than 10.";

   if(gHalt != "")
     {
      Print("Ichialgo HALTED: " + gHalt);
      Alert("Ichialgo: " + gHalt);
      // The timer still runs, so the reason is repeated rather than scrolling
      // away under other experts' output and looking like silence.
      EventSetTimer(30);
      return(INIT_SUCCEEDED);
     }

   if(InpForgetSignals)
      ForgetSignals();

   int period = (InpPollSeconds < 10 ? 10 : InpPollSeconds);
   EventSetTimer(period);

   PrintFormat("Ichialgo 1.01: started. Polling every %ds. Trading is %s.",
               period, InpAllowTrading ? "ON" : "OFF (dry run)");
   if(!InpAllowTrading)
      Print("Ichialgo: dry run - it will log what it WOULD do and place nothing.");

   // Act at once rather than making the first poll wait a full period.
   Poll();
   return(INIT_SUCCEEDED);
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
  }

void OnTimer()
  {
   Poll();
  }

//+------------------------------------------------------------------+
//| One cycle: read the feed, then make the terminal match it.       |
//+------------------------------------------------------------------+
void Poll()
  {
   if(gHalt != "")
     {
      // Every few minutes, not every tick of the timer: loud enough to find,
      // quiet enough to read the rest of the log around it.
      if(gHaltReminders % 10 == 0)
         Print("Ichialgo HALTED: " + gHalt);
      gHaltReminders++;
      return;
     }

   string body = "";
   if(!Fetch(body))
     {
      gPollFailures++;
      /**
       * NOTHING IS CLOSED ON A FAILED POLL.
       *
       * The rule further down is "a position whose signal has vanished from
       * the feed gets closed" - and an HTTP error produces exactly the same
       * shape as a feed with nothing in it. Acting on a failure would close
       * every open position the moment the website hiccups. So a failure
       * returns here, before any reconciliation, every time.
       */
      if(gPollFailures == 1 || gPollFailures % 20 == 0)
         PrintFormat("Ichialgo: feed unavailable (%d in a row). Positions left alone.", gPollFailures);
      return;
     }
   gPollFailures = 0;

   Signal sigs[];
   if(!ParseFeed(body, sigs))
     {
      Print("Ichialgo: could not read the feed. Positions left alone.");
      return;
     }

   for(int i = 0; i < ArraySize(sigs); i++)
      Reconcile(sigs[i]);

   CloseVanished(sigs);
  }

//+------------------------------------------------------------------+
//| HTTP                                                             |
//+------------------------------------------------------------------+
bool Fetch(string &out)
  {
   char  data[];
   char  result[];
   string resultHeaders = "";
   string headers = "Authorization: Bearer " + InpApiKey + "\r\n";

   ResetLastError();
   int status = WebRequest("GET", InpApiUrl, headers, 5000, data, result, resultHeaders);

   if(status == -1)
     {
      int err = GetLastError();
      if(err == 4014 && !gWhitelistWarned)
        {
         gWhitelistWarned = true;
         Print("Ichialgo: WebRequest is not allowed for this URL.");
         Print("  Fix: Tools -> Options -> Expert Advisors -> tick 'Allow WebRequest for listed URL'");
         Print("  and add exactly:  https://www.ichialgo.world");
         Alert("Ichialgo: add https://www.ichialgo.world to the allowed WebRequest URLs.");
        }
      else if(err != 4014)
         PrintFormat("Ichialgo: WebRequest failed, error %d.", err);
      return(false);
     }

   if(status == 401)
     {
      Print("Ichialgo: the feed refused this key (401). Check the ApiKey input.");
      return(false);
     }
   if(status != 200)
     {
      PrintFormat("Ichialgo: feed returned HTTP %d.", status);
      return(false);
     }

   out = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
   return(StringLen(out) > 0);
  }

//+------------------------------------------------------------------+
//| A very small JSON reader.                                        |
//|                                                                  |
//| MQL5 has no JSON parser and pulling a general one in for a shape |
//| this project controls would be more code to be wrong. These read |
//| only what /api/ea emits - which is why that endpoint is versioned|
//| and why `v` is checked before any of this is trusted.            |
//+------------------------------------------------------------------+

// Position just past `"key":` within [from, end), or -1.
int KeyValuePos(const string s, const string key, const int from, const int end)
  {
   string needle = "\"" + key + "\"";
   int p = StringFind(s, needle, from);
   if(p < 0 || p >= end)
      return(-1);
   int i = p + StringLen(needle);
   while(i < end && (StringGetCharacter(s, i) == ' ' || StringGetCharacter(s, i) == '\n' ||
                     StringGetCharacter(s, i) == '\r' || StringGetCharacter(s, i) == '\t'))
      i++;
   if(i >= end || StringGetCharacter(s, i) != ':')
      return(-1);
   i++;
   while(i < end && (StringGetCharacter(s, i) == ' ' || StringGetCharacter(s, i) == '\n' ||
                     StringGetCharacter(s, i) == '\r' || StringGetCharacter(s, i) == '\t'))
      i++;
   return(i < end ? i : -1);
  }

bool JsonStr(const string s, const string key, const int from, const int end, string &out)
  {
   int i = KeyValuePos(s, key, from, end);
   if(i < 0 || StringGetCharacter(s, i) != '"')
      return(false);
   i++;
   int close = StringFind(s, "\"", i);
   if(close < 0 || close > end)
      return(false);
   out = StringSubstr(s, i, close - i);
   return(true);
  }

bool JsonNum(const string s, const string key, const int from, const int end, double &out)
  {
   int i = KeyValuePos(s, key, from, end);
   if(i < 0)
      return(false);
   int j = i;
   while(j < end)
     {
      ushort c = StringGetCharacter(s, j);
      if((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E')
         j++;
      else
         break;
     }
   if(j == i)
      return(false);
   out = StringToDouble(StringSubstr(s, i, j - i));
   return(true);
  }

bool JsonBool(const string s, const string key, const int from, const int end, bool &out)
  {
   int i = KeyValuePos(s, key, from, end);
   if(i < 0)
      return(false);
   out = (StringSubstr(s, i, 4) == "true");
   return(true);
  }

// Reads a flat array of numbers, e.g. "tp":[1.1,1.2,1.3]
int JsonNumArray(const string s, const string key, const int from, const int end, double &out[], const int cap)
  {
   int i = KeyValuePos(s, key, from, end);
   if(i < 0 || StringGetCharacter(s, i) != '[')
      return(0);
   int close = StringFind(s, "]", i);
   if(close < 0 || close > end)
      return(0);
   int n = 0;
   int p = i + 1;
   while(p < close && n < cap)
     {
      while(p < close && (StringGetCharacter(s, p) == ' ' || StringGetCharacter(s, p) == ','))
         p++;
      int j = p;
      while(j < close)
        {
         ushort c = StringGetCharacter(s, j);
         if((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E')
            j++;
         else
            break;
        }
      if(j == p)
         break;
      out[n++] = StringToDouble(StringSubstr(s, p, j - p));
      p = j;
     }
   return(n);
  }

//+------------------------------------------------------------------+
//| Parse the whole feed.                                            |
//+------------------------------------------------------------------+
bool ParseFeed(const string body, Signal &out[])
  {
   ArrayResize(out, 0);

   double version = 0;
   if(!JsonNum(body, "v", 0, StringLen(body), version))
     {
      Print("Ichialgo: feed has no version field - refusing to read it.");
      return(false);
     }
   if((int)version != 1)
     {
      PrintFormat("Ichialgo: feed is version %d, this EA reads version 1. Update the EA.", (int)version);
      return(false);
     }

   int arr = KeyValuePos(body, "open", 0, StringLen(body));
   if(arr < 0 || StringGetCharacter(body, arr) != '[')
      return(false);

   // Walk the array one object at a time, tracking brace depth.
   int p = arr + 1;
   int len = StringLen(body);
   while(p < len)
     {
      ushort c = StringGetCharacter(body, p);
      if(c == ']')
         break;
      if(c != '{')
        {
         p++;
         continue;
        }
      int depth = 0;
      int start = p;
      int q = p;
      bool inStr = false;
      while(q < len)
        {
         ushort d = StringGetCharacter(body, q);
         if(d == '"')
            inStr = !inStr;
         else if(!inStr && d == '{')
            depth++;
         else if(!inStr && d == '}')
           {
            depth--;
            if(depth == 0)
               break;
           }
         q++;
        }
      if(depth != 0)
         return(false);

      Signal s;
      if(ReadSignal(body, start, q, s))
        {
         int n = ArraySize(out);
         ArrayResize(out, n + 1);
         out[n] = s;
        }
      p = q + 1;
     }
   return(true);
  }

bool ReadSignal(const string body, const int from, const int end, Signal &s)
  {
   double d = 0;
   string side = "";

   if(!JsonStr(body, "id", from, end, s.id))
      return(false);
   if(!JsonStr(body, "pair", from, end, s.pair))
      return(false);
   if(!JsonStr(body, "side", from, end, side))
      return(false);
   if(!JsonNum(body, "bar", from, end, d))
      return(false);
   s.bar = (long)d;
   if(!JsonNum(body, "entry", from, end, s.entry) || s.entry <= 0)
      return(false);
   if(!JsonNum(body, "sl", from, end, s.sl) || s.sl <= 0)
      return(false);

   s.isBuy = (side == "BUY");
   s.tpCount = JsonNumArray(body, "tp", from, end, s.tp, 3);
   if(s.tpCount <= 0)
      return(false);

   if(!JsonNum(body, "hit", from, end, d))
      d = 0;
   s.hit = (int)d;

   s.be = false;
   s.beStop = 0;
   bool be = false;
   if(JsonBool(body, "be", from, end, be) && be)
     {
      if(JsonNum(body, "beStop", from, end, s.beStop) && s.beStop > 0)
         s.be = true;
     }
   return(true);
  }

//+------------------------------------------------------------------+
//| Broker symbol for a six-letter pair.                             |
//|                                                                  |
//| "EUR/USD" is EURUSD, EURUSD.a, EURUSDm or EURUSD-ECN depending on|
//| the broker and the account. Guessing wrong means the EA opens    |
//| nothing and looks broken, so it searches the terminal's own list |
//| rather than assuming.                                            |
//+------------------------------------------------------------------+
bool ResolveSymbol(const string pair, string &out)
  {
   if(StringLen(InpSymbolSuffix) > 0)
     {
      out = pair + InpSymbolSuffix;
      return(SymbolSelect(out, true));
     }

   // Exact first - the common case, and it avoids matching EURUSD.fx when
   // plain EURUSD is right there.
   if(SymbolSelect(pair, true))
     {
      out = pair;
      return(true);
     }

   int total = SymbolsTotal(false);
   for(int i = 0; i < total; i++)
     {
      string name = SymbolName(i, false);
      // Keep only the letters, so EURUSD.a, EURUSDm and EURUSD-ECN all
      // reduce to EURUSD - and a suffix that contains letters (".fx") does
      // not, which is why the exact match above is tried first.
      string letters = "";
      for(int k = 0; k < StringLen(name); k++)
        {
         ushort c = StringGetCharacter(name, k);
         if((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'))
            letters += ShortToString(c);
        }
      StringToUpper(letters);
      if(letters == pair)
        {
         out = name;
         return(SymbolSelect(out, true));
        }
     }
   return(false);
  }

//+------------------------------------------------------------------+
//| Pip size: a pip is ten points on a 3- or 5-digit quote.          |
//+------------------------------------------------------------------+
double PipSize(const string sym)
  {
   int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(sym, SYMBOL_POINT);
   return((digits == 3 || digits == 5) ? point * 10.0 : point);
  }

//+------------------------------------------------------------------+
//| Lots for a given stop distance, from the risk percentage.        |
//|                                                                  |
//| Returns 0 when the account cannot express the trade at all.      |
//+------------------------------------------------------------------+
double LotsFor(const string sym, const double entry, const double sl)
  {
   double distance = MathAbs(entry - sl);
   if(distance <= 0)
      return(0);

   double tickValue = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE);
   double tickSize  = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   if(tickValue <= 0 || tickSize <= 0)
      return(0);

   double lossPerLot = (distance / tickSize) * tickValue;
   if(lossPerLot <= 0)
      return(0);

   double risk = AccountInfoDouble(ACCOUNT_BALANCE) * InpRiskPercent / 100.0;
   double lots = risk / lossPerLot;

   double step = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   double min  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double max  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   if(step <= 0)
      step = 0.01;

   lots = MathFloor(lots / step) * step;
   if(lots > max)
      lots = max;
   if(lots < min)
      return(0);

   // Round to the step's own precision, or OrderSend rejects 0.030000000001.
   int prec = (int)MathMax(0, MathCeil(-MathLog10(step)));
   return(NormalizeDouble(lots, prec));
  }

//+------------------------------------------------------------------+
//| Our positions are tagged by magic number AND by comment.         |
//|                                                                  |
//| "IA|<bar>" is 13 characters, fits the comment field, and is      |
//| unique per pair per signal bar - the pair is implied by the      |
//| position itself. No state file to lose, so a terminal restart    |
//| re-adopts its own positions instead of orphaning them.           |
//+------------------------------------------------------------------+
string TagFor(const Signal &s)
  {
   return("IA|" + IntegerToString(s.bar));
  }

// "IA|" and the ten digits of the bar time, whatever the broker added
// after them. "" when the text is not ours or has been cut short.
string TagIn(const string comment)
  {
   if(StringFind(comment, "IA|") != 0 || StringLen(comment) < 13)
      return("");
   for(int i = 3; i < 13; i++)
     {
      ushort c = StringGetCharacter(comment, i);
      if(c < '0' || c > '9')
         return("");
     }
   return(StringSubstr(comment, 0, 13));
  }

/**
 * Which signal the SELECTED position belongs to, or "" if it cannot be told.
 *
 * The position's comment is not enough on its own. Some brokers blank or
 * rewrite it, typically when part of the position is closed. Such a trade
 * was invisible to this EA from then on: no break-even move, no TP2, and
 * it stayed open after being closed on the admin page. The order that
 * opened the position keeps its own comment in the account history, so
 * that is where the answer comes from when the position has lost it.
 */
string PositionTag()
  {
   string tag = TagIn(PositionGetString(POSITION_COMMENT));
   if(tag != "")
      return(tag);
   if(!HistorySelectByPosition(PositionGetInteger(POSITION_IDENTIFIER)))
      return("");
   // Newest first: a netting account can reuse one position for two trades.
   for(int i = HistoryOrdersTotal() - 1; i >= 0; i--)
     {
      ulong order = HistoryOrderGetTicket(i);
      if(order == 0)
         continue;
      tag = TagIn(HistoryOrderGetString(order, ORDER_COMMENT));
      if(tag != "")
         return(tag);
     }
   return("");
  }

ulong FindPosition(const string sym, const string tag)
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic)
         continue;
      if(PositionGetString(POSITION_SYMBOL) != sym)
         continue;
      if(PositionTag() != tag)
         continue;
      return(ticket);
     }
   return(0);
  }

// How many targets this EA has already taken off. Kept in a terminal
// global variable so it survives a restart; the position itself cannot
// carry it, because a partial close rewrites the volume and nothing else.
string ScaleKey(const string tag, const string sym)
  {
   return("IA_" + sym + "_" + tag);
  }

int ScaledSoFar(const string key)
  {
   return(GlobalVariableCheck(key) ? (int)GlobalVariableGet(key) : 0);
  }

//+------------------------------------------------------------------+
//| Make one signal true in the terminal.                            |
//+------------------------------------------------------------------+
void Reconcile(const Signal &s)
  {
   string sym = "";
   if(!ResolveSymbol(s.pair, sym))
     {
      PrintFormat("Ichialgo: no symbol on this account matches %s - skipping.", s.pair);
      return;
     }

   string tag = TagFor(s);
   ulong ticket = FindPosition(sym, tag);

   if(ticket == 0)
     {
      /**
       * THE MARKER'S EXISTENCE, NOT ITS VALUE.
       *
       * A trade stopped out by the broker is gone from the terminal while
       * the server still lists it - the scan that resolves it runs every
       * five minutes. Testing the marker's VALUE here (> 0, meaning
       * something was scaled) would read a freshly stopped-out trade as
       * never opened and enter it again, at a worse price, seconds after
       * the stop. GlobalVariableCheck asks the right question: has this
       * signal ever been acted on at all.
       */
      if(GlobalVariableCheck(ScaleKey(tag, sym)))
         return;
      TryOpen(s, sym, tag);
      return;
     }

   Manage(s, sym, tag, ticket);
  }

//+------------------------------------------------------------------+
//| Open, if the price has not already run away from the signal.     |
//+------------------------------------------------------------------+
void TryOpen(const Signal &s, const string sym, const string tag)
  {
   // SYMBOL_TRADE_MODE_DISABLED is 0, so `!value` would work here and read
   // as a mistake. Said plainly instead: anything short of full trading
   // (close-only, long-only, disabled) is not a symbol to open on.
   if((ENUM_SYMBOL_TRADE_MODE)SymbolInfoInteger(sym, SYMBOL_TRADE_MODE) != SYMBOL_TRADE_MODE_FULL)
      return;

   double ask = SymbolInfoDouble(sym, SYMBOL_ASK);
   double bid = SymbolInfoDouble(sym, SYMBOL_BID);
   double now = s.isBuy ? ask : bid;
   if(now <= 0)
      return;

   /**
    * THE LATE-ENTRY RULE.
    *
    * A signal is priced at a bar's close, detected about a minute later and
    * polled up to PollSeconds after that, so price has usually moved. Taken
    * at market regardless, a signal that has already run eight pips arrives
    * with a worse reward and a nearer stop than the one published - and the
    * account then quietly stops matching the website's figures.
    *
    * Movement in EITHER direction counts against the limit. Entering late
    * in the trade's own favour is not the harmless case it sounds like: it
    * is the one that buys a shorter run to the target over a longer fall to
    * the stop, which is the reward-to-risk quietly getting worse.
    */
   double pip = PipSize(sym);
   double movedPips = MathAbs(now - s.entry) / pip;
   if(movedPips > InpMaxSlipPips)
     {
      /**
       * The PRICE it compared against, at the symbol's own digits, and the
       * distance to two decimals.
       *
       * The first version printed one decimal and no price, so a skip at
       * 3.04 pips read as "3.0 pips ... (limit 3.0)" - a line that looks
       * like a bug in the comparison and is impossible to check, because by
       * the time anyone reads the log the price has moved on. Printing what
       * it actually saw makes the decision auditable instead of arguable.
       */
      /**
       * LOGGED ONCE, BUT NOT WRITTEN OFF.
       *
       * The first version marked the signal as dealt with here, to stop the
       * same line appearing every thirty seconds. That threw away trades:
       * price four pips past the entry drifts back to it minutes later, the
       * published stop and targets still apply, and the EA had already
       * decided never to look again. The cure for a repeating log line is
       * to log less, not to abandon a signal the server still lists.
       */
      if(!SkipAlreadyLogged(tag))
        {
         int dg = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
         PrintFormat("Ichialgo: %s %s not taken yet - %s is %.2f pips from the %s entry (limit %.1f). Still watching.",
                     sym, s.isBuy ? "BUY" : "SELL",
                     DoubleToString(now, dg), movedPips, DoubleToString(s.entry, dg), InpMaxSlipPips);
         MarkSkipLogged(tag);
        }
      return;
     }

   double lots = LotsFor(sym, s.entry, s.sl);
   if(lots <= 0)
     {
      // Also logged once rather than written off: a deposit, or a smaller
      // stop on the next signal, can make this tradeable later.
      if(!SkipAlreadyLogged(tag))
        {
         PrintFormat("Ichialgo: %s not taken - %.1f%% of balance cannot cover a %.1f pip stop at this broker's minimum lot.",
                     sym, InpRiskPercent, MathAbs(s.entry - s.sl) / pip);
         MarkSkipLogged(tag);
        }
      return;
     }

   /**
    * SCALING NEEDS THREE LOTS' WORTH OF STEPS.
    *
    * With a 0.01 minimum and a 0.01 step, closing thirds needs at least
    * 0.03. Below that the partials would silently fail, so the trade runs
    * whole to TP3 instead - stated in the log rather than discovered.
    */
   double step = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   double min  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   bool   canScale = (s.tpCount >= 2) && (lots >= 3.0 * MathMax(step, min) - 1e-9);

   double tpFinal = s.tp[s.tpCount - 1];

   if(!InpAllowTrading)
     {
      PrintFormat("Ichialgo DRY RUN: would %s %.2f %s at %.5f, stop %.5f, tp %.5f%s",
                  s.isBuy ? "BUY" : "SELL", lots, sym, now, s.sl, tpFinal,
                  canScale ? "" : "  (too small to scale out)");
      return;
     }

   trade.SetDeviationInPoints(InpDeviation);
   bool ok = s.isBuy
             ? trade.Buy(lots, sym, 0.0, s.sl, tpFinal, tag)
             : trade.Sell(lots, sym, 0.0, s.sl, tpFinal, tag);

   if(!ok)
     {
      PrintFormat("Ichialgo: %s open failed - %d %s", sym, trade.ResultRetcode(), trade.ResultRetcodeDescription());
      return;
     }

   // 0 = opened, nothing scaled yet. 3 = opened but never to be scaled.
   GlobalVariableSet(ScaleKey(tag, sym), canScale ? 0 : 3);
   PrintFormat("Ichialgo: %s %s %.2f at %.5f, stop %.5f, tp %.5f%s",
               s.isBuy ? "BUY" : "SELL", sym, lots, trade.ResultPrice(), s.sl, tpFinal,
               canScale ? "" : "  (running whole to the final target)");
  }

//+------------------------------------------------------------------+
//| Keep an open position in step with the server.                   |
//+------------------------------------------------------------------+
void Manage(const Signal &s, const string sym, const string tag, const ulong ticket)
  {
   if(!PositionSelectByTicket(ticket))
      return;

   string key = ScaleKey(tag, sym);
   int scaled = ScaledSoFar(key);

   // -- the break-even move -----------------------------------------------
   // Mirrored, not derived. The server decides when the stop moves; this
   // only makes the broker agree with it.
   if(s.be)
     {
      double current = PositionGetDouble(POSITION_SL);
      double point = SymbolInfoDouble(sym, SYMBOL_POINT);
      if(MathAbs(current - s.beStop) > point / 2.0)
        {
         if(!InpAllowTrading)
            PrintFormat("Ichialgo DRY RUN: would move %s stop to %.5f", sym, s.beStop);
         else if(trade.PositionModify(ticket, s.beStop, PositionGetDouble(POSITION_TP)))
            PrintFormat("Ichialgo: %s stop moved to break-even at %.5f", sym, s.beStop);
         else
            PrintFormat("Ichialgo: %s stop move failed - %d %s", sym,
                        trade.ResultRetcode(), trade.ResultRetcodeDescription());
        }
     }

   // -- the partials ------------------------------------------------------
   // scaled == 3 means this trade is not being scaled at all: it was too
   // small, or it was adopted after a restart with its history unknown.
   if(scaled >= 3 || s.hit <= scaled)
      return;

   /**
    * Close one third of the ORIGINAL position per target, computed from
    * what is left rather than from a remembered starting size: with `n`
    * thirds still in the market, one of them is 1/n of the current volume.
    * n = 3 - scaled, so the fractions come out 1/3, then 1/2, then the
    * remainder - and nothing has to be stored but the count.
    */
   while(scaled < s.hit && scaled < 2)
     {
      if(!PositionSelectByTicket(ticket))
         return;
      double volume = PositionGetDouble(POSITION_VOLUME);
      int    left   = 3 - scaled;
      double step   = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
      if(step <= 0)
         step = 0.01;
      int    prec   = (int)MathMax(0, MathCeil(-MathLog10(step)));
      double slice  = NormalizeDouble(MathFloor((volume / left) / step) * step, prec);

      if(slice < SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN) || volume - slice < SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN))
        {
         // Cannot split what is left and leave a legal position behind.
         // Stop trying, and let the broker's take-profit finish the job.
         GlobalVariableSet(key, 3);
         return;
        }

      if(!InpAllowTrading)
        {
         PrintFormat("Ichialgo DRY RUN: would close %.2f of %s at TP%d", slice, sym, scaled + 1);
         return;
        }

      if(!trade.PositionClosePartial(ticket, slice))
        {
         PrintFormat("Ichialgo: %s partial close failed - %d %s", sym,
                     trade.ResultRetcode(), trade.ResultRetcodeDescription());
         return;   // try again next poll rather than losing count
        }

      scaled++;
      GlobalVariableSet(key, scaled);
      PrintFormat("Ichialgo: %s TP%d - closed %.2f, %d third%s still running.",
                  sym, scaled, slice, 3 - scaled, (3 - scaled) == 1 ? "" : "s");
     }
  }

//+------------------------------------------------------------------+
//| Anything of ours the server no longer lists is finished.         |
//|                                                                  |
//| Usually the broker's own stop or take-profit has already closed  |
//| it and there is nothing here to do. This is the backstop for the |
//| rest: a trade settled by hand on the admin page, or one the      |
//| resolver ended on a level the broker did not hold.               |
//+------------------------------------------------------------------+
void CloseVanished(const Signal &sigs[])
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagic)
         continue;

      string sym = PositionGetString(POSITION_SYMBOL);
      string tag = PositionTag();
      if(tag == "")
        {
         // Ours by magic number, but nothing says which signal. Closing it
         // on a guess could end a live trade, so it is reported instead.
         string unknown = "ticket " + IntegerToString((long)ticket);
         if(!SkipAlreadyLogged(unknown))
           {
            MarkSkipLogged(unknown);
            string warning = "Ichialgo: " + sym + " " + unknown
                             + " has lost its signal label. This EA cannot manage it - close it by hand.";
            Print(warning);
            Alert(warning);
           }
         continue;
        }

      bool   listed = false;
      for(int k = 0; k < ArraySize(sigs); k++)
        {
         if(TagFor(sigs[k]) != tag)
            continue;
         string want = "";
         if(ResolveSymbol(sigs[k].pair, want) && want == sym)
           {
            listed = true;
            break;
           }
        }
      if(listed)
         continue;

      if(!InpAllowTrading)
        {
         PrintFormat("Ichialgo DRY RUN: would close %s (%s) - the server no longer lists it.", sym, tag);
         continue;
        }
      if(trade.PositionClose(ticket))
         PrintFormat("Ichialgo: %s closed - the server resolved it.", sym);
      else
         PrintFormat("Ichialgo: %s close failed - %d %s", sym,
                     trade.ResultRetcode(), trade.ResultRetcodeDescription());
     }

   CleanMarkers();
  }

// Scale markers for positions that no longer exist. Without this they
// accumulate in the terminal for ever, and a reused signal bar - which
// cannot happen, but costs nothing to be safe about - would read a stale
// count.
void CleanMarkers()
  {
   for(int i = GlobalVariablesTotal() - 1; i >= 0; i--)
     {
      string name = GlobalVariableName(i);
      if(StringFind(name, "IA_") != 0)
         continue;
      // IA_<symbol>_IA|<bar>
      int bar = StringFind(name, "_IA|");
      if(bar < 0)
         continue;
      string sym = StringSubstr(name, 3, bar - 3);
      string tag = StringSubstr(name, bar + 1);
      if(FindPosition(sym, tag) == 0 && (TimeCurrent() - (datetime)GlobalVariableTime(name)) > 7 * 86400)
         GlobalVariableDel(name);
     }
  }
//+------------------------------------------------------------------+
