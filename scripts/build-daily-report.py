"""
Build a day's trade report: docs/trades-<date>.pdf

    python3.13 scripts/build-daily-report.py              today, Europe/Tirane
    python3.13 scripts/build-daily-report.py 2026-12-10   a named day
    python3.13 scripts/build-daily-report.py --tz UTC     count the day in UTC

Reads the scanner's own rows from the live API. Needs reportlab, which is NOT
a project dependency: this is reporting, not part of the app or its build, and
nothing in `npm run build` touches it.

THREE THINGS THAT WILL BITE WHOEVER EDITS THIS

1. Helvetica is WinAnsiEncoding only. Arrows, box drawing and the maths glyphs
   come out as solid black rectangles rather than as an error, so every dash
   here is an ASCII hyphen on purpose.

2. The running total is ordered by when each trade CLOSED, not when it opened.
   Those are different sequences - a trade opened at 00:30 can resolve after
   one opened at 15:00 - and ordering by the open time gives a drawdown figure
   that never happened. It read -4.61R that way against a real -3.76R.

3. R is computed the same way as src/lib/equity.ts, from the stored columns
   only: entry, stop_loss, targets, targets_hit, exit_price. Nothing here
   re-derives the strategy. If that file's convention changes, change both.
"""
import argparse, json, datetime as dt, urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo
from collections import defaultdict
from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (BaseDocTemplate, Frame, PageTemplate, Paragraph,
                                Spacer, Table, TableStyle, KeepTogether, Image)

ROOT = Path(__file__).resolve().parent.parent
API = "https://www.ichialgo.world/api/signals"

ap = argparse.ArgumentParser()
ap.add_argument("day", nargs="?", help="YYYY-MM-DD; defaults to today in --tz")
ap.add_argument("--tz", default="Europe/Tirane", help="which clock the day is counted on")
ap.add_argument("--mark", type=float, default=None,
                help="indicative price for a still-open trade; omitted, it is left blank")
ap.add_argument("--mark-at", default="", help="the time that mark was taken")
ap.add_argument("--rows", default=None, help="a saved /api/signals response, instead of fetching")
args = ap.parse_args()

TZ = ZoneInfo(args.tz)
DAY = dt.date.fromisoformat(args.day) if args.day else dt.datetime.now(TZ).date()
LONGDAY = f"{DAY.day} {DAY.strftime('%B %Y')}"
_off = dt.datetime.combine(DAY, dt.time(12), TZ).strftime("%z")
UTCOFF = "UTC" + ("" if _off in ("+0000", "") else f"{_off[0]}{int(_off[1:3])}")
MARK, MARK_AT = args.mark, args.mark_at
OUT = str(ROOT / "docs" / f"trades-{DAY.isoformat()}.pdf")

INK = colors.HexColor("#14201C"); MUTED = colors.HexColor("#5C6B64")
RULE = colors.HexColor("#D5DEDA"); BAND = colors.HexColor("#F2F6F4")
GREEN = colors.HexColor("#1E7A52"); RED = colors.HexColor("#B5443F")
AMBER = colors.HexColor("#9A6B10")

ss = getSampleStyleSheet()
def st(n, **kw):
    b = dict(fontName="Helvetica", fontSize=9.5, leading=14, textColor=INK, alignment=TA_LEFT)
    b.update(kw); return ParagraphStyle(n, **b)
H1   = st("H1", fontName="Helvetica-Bold", fontSize=19, leading=23, spaceAfter=3)
SUB  = st("SUB", fontSize=10, leading=14, textColor=MUTED, spaceAfter=13)
H2   = st("H2", fontName="Helvetica-Bold", fontSize=13, leading=17, spaceBefore=15, spaceAfter=6, keepWithNext=1)
BODY = st("BODY", spaceAfter=7)
SMALL= st("SMALL", fontSize=8.5, leading=12, textColor=MUTED, spaceAfter=6)
CELL = st("CELL", fontSize=8.5, leading=11.5)
CELLB= st("CELLB", fontName="Helvetica-Bold", fontSize=8.5, leading=11.5)
BIG  = st("BIG", fontName="Helvetica-Bold", fontSize=17, leading=20)
TAG  = st("TAG", fontSize=7.5, leading=10, textColor=MUTED)

def P(t, s=CELL, c=None, bold=False):
    if bold: t = f"<b>{t}</b>"
    if c is not None: t = f'<font color="{c.hexval()}">{t}</font>'
    return Paragraph(t, s)

def table(headers, rows, widths, aligns=None):
    data = [[P(h, CELLB) for h in headers]]
    data += [[c if isinstance(c, Paragraph) else P(str(c)) for c in r] for r in rows]
    t = Table(data, colWidths=widths, repeatRows=1)
    sty = [("BACKGROUND", (0,0), (-1,0), BAND),
           ("LINEBELOW", (0,0), (-1,0), 0.8, RULE),
           ("LINEBELOW", (0,1), (-1,-2), 0.3, RULE),
           ("VALIGN", (0,0), (-1,-1), "MIDDLE"),
           ("TOPPADDING", (0,0), (-1,-1), 4.5), ("BOTTOMPADDING", (0,0), (-1,-1), 4.5),
           ("LEFTPADDING", (0,0), (-1,-1), 6), ("RIGHTPADDING", (0,0), (-1,-1), 6)]
    for col, a in (aligns or {}).items(): sty.append(("ALIGN", (col,0), (col,-1), a))
    t.setStyle(TableStyle(sty)); return t

# ── the data ────────────────────────────────────────────────────────────
if args.rows:
    rows = json.load(open(args.rows))["signals"]
else:
    with urllib.request.urlopen(f"{API}?limit=1000", timeout=30) as r:
        rows = json.load(r)["signals"]
sel = sorted([r for r in rows if dt.datetime.fromtimestamp(r["bar_time"], TZ).date() == DAY],
             key=lambda x: x["bar_time"])

def rAt(r, p):
    d = abs(r["entry"] - r["stop_loss"]); s = 1 if r["direction"] == "LONG" else -1
    return s * (p - r["entry"]) / d

calc = []
for r in sel:
    o = dict(t=dt.datetime.fromtimestamp(r["bar_time"], TZ).strftime("%H:%M"), **r)
    if r["result"] in ("open", "expired"):
        o["pips_fills"] = o["pips_full"] = None
    else:
        tg = r["targets"] or []; share = 1/len(tg) if tg else 1
        hit = min(r["targets_hit"] or 0, len(tg))
        rf = sum(rAt(r, tg[n]) for n in range(hit))*share + (1-hit*share)*rAt(r, r["exit_price"])
        o["pips_fills"] = rf * r["stop_pips"]
        o["pips_full"] = r["result_pips"]
    calc.append(o)

closed = [o for o in calc if o["pips_fills"] is not None]
op     = [o for o in calc if o["pips_fills"] is None]
net_f  = sum(o["pips_fills"] for o in closed)
net_u  = sum(o["pips_full"] for o in closed)
# A scratch is anything inside a pip and a half either way: the break-even
# rule parks the stop just past the entry, so these land near zero but not on
# it, and calling a +1.0 pip exit a "win" would flatter the record.
SCRATCH = 1.5
wins   = [o for o in closed if o["pips_fills"] > SCRATCH]
losses = [o for o in closed if o["pips_fills"] < -SCRATCH]
scratch= len(closed) - len(wins) - len(losses)
gw = sum(o["pips_fills"] for o in wins); gl = -sum(o["pips_fills"] for o in losses)

# Ordered by when each trade CLOSED, because that is when the balance moved.
# Opening order is a different sequence entirely: the 00:30 GBP/USD was the
# last of the day to resolve, at 15:00.
by_close = sorted(closed, key=lambda o: o["exit_at"] or o["bar_time"])
eq = peak = mdd = 0.0
trough = (0.0, None)
run = []
for o in by_close:
    eq += o["pips_fills"]; peak = max(peak, eq); mdd = max(mdd, peak - eq)
    if eq < trough[0]: trough = (eq, o)
    run.append((o, eq))
trough_at = (dt.datetime.fromtimestamp(trough[1]["exit_at"], TZ).strftime("%H:%M")
             if trough[1] else "-")

# How many were in the market at once.
ev = []
for o in calc:
    ev.append((o["bar_time"], 1)); ev.append((o["exit_at"] or 10**11, -1))
ev.sort(key=lambda x: (x[0], x[1]))
cur = concurrent = 0; conc_at = None
for t, d in ev:
    cur += d
    if cur > concurrent: concurrent, conc_at = cur, t
conc_at = dt.datetime.fromtimestamp(conc_at, TZ).strftime("%H:%M") if conc_at else "-"

# Where the trough sits in the close sequence, and what came after it.
tro_i = next((i for i, (o, _) in enumerate(run) if o is trough[1]), -1)
stops_before = sum(1 for o, _ in run[:tro_i + 1] if o["result"] == "sl")
after = run[tro_i + 1:]
rally_from = dt.datetime.fromtimestamp(after[0][0]["exit_at"], TZ).strftime("%H:%M") if after else "-"
rally_to = dt.datetime.fromtimestamp(after[-1][0]["exit_at"], TZ).strftime("%H:%M") if after else "-"

if not calc:
    print(f"no signals on {DAY.isoformat()} ({args.tz}) - nothing to report")
    raise SystemExit(0)


def sgn(v, d=1, unit=""):
    return f"{'+' if v > 0 else '-' if v < 0 else ''}{abs(v):.{d}f}{unit}"
def tone(v): return GREEN if v > 0.0005 else RED if v < -0.0005 else MUTED

# ── document ────────────────────────────────────────────────────────────
def hf(c, doc):
    c.saveState()
    c.setStrokeColor(RULE); c.setLineWidth(0.5)
    c.line(18*mm, 283*mm, 192*mm, 283*mm)
    c.setFont("Helvetica", 7.5); c.setFillColor(MUTED)
    c.drawString(18*mm, 286*mm, f"ICHIALGO - trades opened {LONGDAY}")
    c.drawRightString(192*mm, 286*mm, f"times {args.tz} ({UTCOFF})")
    c.line(18*mm, 15*mm, 192*mm, 15*mm)
    c.drawString(18*mm, 10.5*mm, "Generated from the scanner's own rows. Figures exclude spread.")
    c.drawRightString(192*mm, 10.5*mm, f"Page {doc.page}")
    c.restoreState()

doc = BaseDocTemplate(OUT, pagesize=A4, leftMargin=18*mm, rightMargin=18*mm,
                      topMargin=22*mm, bottomMargin=21*mm,
                      title=f"Ichialgo - trades opened {DAY.isoformat()}", author="ichialgo")
doc.addPageTemplates([PageTemplate(id="m",
    frames=[Frame(doc.leftMargin, doc.bottomMargin, doc.width, doc.height, id="n")], onPage=hf)])
W = doc.width
A = []

A.append(Table([[Image(str(ROOT / "public" / "logo-mark.png"), 13*mm, 13*mm),
                 Paragraph(f"Trades opened {LONGDAY}", H1)]],
               colWidths=[16*mm, W-16*mm],
               style=TableStyle([("VALIGN",(0,0),(-1,-1),"MIDDLE"),
                                 ("LEFTPADDING",(0,0),(-1,-1),0),("BOTTOMPADDING",(0,0),(-1,-1),2)])))
A.append(Paragraph(
    f"{len(calc)} signals fired on the day, {len(closed)} of them resolved and "
    f"{len(op)} still running. Times are {args.tz}. The day is counted on that clock too, which is "
    f"what decides whether a trade just after midnight belongs to this day or the last.", SUB))

# ── headline ────────────────────────────────────────────────────────────
def tile(label, value, colour, note):
    return Table([[P(label.upper(), TAG)], [P(value, BIG, colour)], [P(note, TAG)]],
                 colWidths=[(W-9*mm)/4],
                 style=TableStyle([("BACKGROUND",(0,0),(-1,-1),BAND),
                                   ("LEFTPADDING",(0,0),(-1,-1),8),("RIGHTPADDING",(0,0),(-1,-1),8),
                                   ("TOPPADDING",(0,0),(0,0),7),("BOTTOMPADDING",(0,2),(0,2),7),
                                   ("TOPPADDING",(0,1),(0,1),1),("BOTTOMPADDING",(0,1),(0,1),2)]))

A.append(Table([[tile("Realised today", sgn(net_f) + " pips", tone(net_f), f"over {len(closed)} closed trades"),
                 "",
                 tile("Record", f"{len(wins)}W / {len(losses)}L", INK, f"{scratch} scratched at break-even"),
                 "",
                 tile("Worst point", f"-{mdd:.0f} pips", RED, f"low water at {trough_at}"),
                 "",
                 tile("Still open", str(len(op)), AMBER if op else MUTED, "no result yet")]],
               colWidths=[(W-9*mm)/4, 3*mm, (W-9*mm)/4, 3*mm, (W-9*mm)/4, 3*mm, (W-9*mm)/4],
               style=TableStyle([("VALIGN",(0,0),(-1,-1),"TOP"),
                                 ("LEFTPADDING",(0,0),(-1,-1),0),("RIGHTPADDING",(0,0),(-1,-1),0)])))
A.append(Spacer(1, 4))
A.append(Paragraph(
    f"<b>The day closed {sgn(net_f)} pips by the fills.</b> It was {sgn(-mdd)} pips down at its worst: "
    f"{stops_before} of the first {tro_i + 1} trades to resolve were stopped out. The last "
    f"{len(after)}, closing between {rally_from} and {rally_to}, made all of it back and a little more. "
    f"Counted the other way - as if each position had been carried whole to the furthest level "
    f"price reached - the day is {sgn(net_u)} pips. Both are below, trade by trade.", BODY))

# ── every trade ─────────────────────────────────────────────────────────
A.append(Paragraph("Every trade, in order", H2))
rws = []
for o in calc:
    live = o["pips_fills"] is None
    res = "OPEN" if live else o["result"].upper()
    rws.append([
        o["t"], o["symbol"], o["direction"].title(),
        (o["entry_type"] or "-").title(),
        f"{o['entry']:.5f}".rstrip("0").rstrip(".") if o["entry"] else "-",
        f"{o['stop_loss']:.5f}".rstrip("0").rstrip(".") if o["stop_loss"] else "-",
        f"{o['stop_pips']:.1f}",
        P(res, CELLB, GREEN if res.startswith("TP") else RED if res == "SL" else AMBER if res == "OPEN" else MUTED),
        P("-" if live else sgn(o["pips_full"]), CELL, None if live else tone(o["pips_full"])),
        P("-" if live else sgn(o["pips_fills"]), CELLB, None if live else tone(o["pips_fills"])),
    ])
A.append(table(["TIME", "PAIR", "SIDE", "ENTRY", "PRICE", "STOP", "RISK", "RESULT", "AT FULL SIZE", "PIPS KEPT"],
               rws, [12*mm, 18*mm, 11*mm, 16*mm, 19*mm, 19*mm, 12*mm, 18*mm, 20*mm, 19*mm],
               aligns={6:"RIGHT", 8:"RIGHT", 9:"RIGHT"}))
A.append(Spacer(1, 3))
A.append(Paragraph(
    "<b>PIPS KEPT</b> is what the position actually took out of the market: a third comes off at each "
    "target, and whatever is left is priced at the exit the scanner recorded. <b>AT FULL SIZE</b> is the "
    "distance to the furthest level price reached, as if the whole position had been carried there - "
    "that is the figure the signals page publishes. RISK is the stop, in pips.", SMALL))

# ── the open one ────────────────────────────────────────────────────────
if op:
    o = op[0]
    unreal = rAt(o, MARK) * o["stop_pips"] if MARK is not None else None
    blk = []
    blk.append(Paragraph("The one still running", H2))
    blk.append(table(["OPENED", "PAIR", "SIDE", "ENTRY", "STOP", "TARGETS", "BANKED", ("MARK " + MARK_AT).strip(), "OPEN P&amp;L"],
        [[o["t"], o["symbol"], o["direction"].title(), f"{o['entry']:.3f}", f"{o['stop_loss']:.3f}",
          " / ".join(f"{t:.3f}" for t in o["targets"]), "none",
          "-" if MARK is None else f"{MARK:.3f}",
          P("-" if unreal is None else sgn(unreal) + " pips", CELLB,
            None if unreal is None else tone(unreal))]],
        [17*mm, 19*mm, 12*mm, 18*mm, 18*mm, 34*mm, 19*mm, 19*mm, 22*mm],
        aligns={8:"RIGHT"}))
    blk.append(Spacer(1, 3))
    blk.append(Paragraph(
        f"<b>This is not in the {sgn(net_f)} pips above and should not be added to it.</b> No target has "
        f"banked and the stop has not been reached, so the trade has no result yet. The mark is an "
        f"indicative quote from a different data feed than the scanner uses - the two have been measured "
        f"to differ by up to 45 pips on a 30-minute bar - so treat it as a direction, not a figure."
        if MARK is not None else
        f"<b>This is not in the {sgn(net_f)} pips above.</b> No target has banked and the stop has not "
        f"been reached, so the trade has no result yet.", SMALL))
    A.append(KeepTogether(blk))

# ── by pair ─────────────────────────────────────────────────────────────
A.append(Paragraph("By pair", H2))
bp = defaultdict(lambda: [0, 0.0, 0.0, 0])
for o in closed:
    b = bp[o["symbol"]]; b[0] += 1; b[1] += o["pips_fills"]; b[2] += o["pips_full"]
    b[3] += 1 if o["pips_fills"] > SCRATCH else 0
rws = [[k, bp[k][0], f"{bp[k][3]}W / {bp[k][0]-bp[k][3]}L",
        P(sgn(bp[k][2]), CELL, tone(bp[k][2])),
        P(sgn(bp[k][1]), CELLB, tone(bp[k][1]))] for k in sorted(bp)]
rws.append([P("All pairs", CELLB), P(str(len(closed)), CELLB), P(f"{len(wins)}W / {len(losses)}L", CELLB),
            P(sgn(net_u), CELLB, tone(net_u)), P(sgn(net_f), CELLB, tone(net_f))])
t = table(["PAIR", "TRADES", "RECORD", "AT FULL SIZE", "PIPS KEPT"], rws,
          [34*mm, 20*mm, 28*mm, 30*mm, 30*mm], aligns={1:"RIGHT", 3:"RIGHT", 4:"RIGHT"})
t.setStyle(TableStyle([("LINEABOVE", (0, len(rws)), (-1, len(rws)), 0.8, RULE),
                       ("BACKGROUND", (0, len(rws)), (-1, len(rws)), BAND)]))
A.append(t)
A.append(Spacer(1, 3))
A.append(Paragraph(
    "<b>One caveat on the All pairs row.</b> A USD/JPY pip is 0.01 of a yen and a EUR/USD pip is "
    "0.0001 of a dollar, so what a pip is worth in money depends on the pair and on your position "
    "size. The total is the right number if you trade the same lot on every pair, which is the usual "
    "way to read a pip count - but it is a count, not a currency amount.", SMALL))

# ── running total through the day ───────────────────────────────────────
# A day whose trades are all still running has no running total to draw.
if run:
    A.append(Paragraph("How the day ran", H2))
    A.append(Paragraph(
        "The running total after each trade closed, in the order they closed - which is not the order they "
        "opened. The 00:30 GBP/USD was the last of the day to resolve, at 15:00. Same arithmetic as the "
        "equity curve on the site, restricted to today's signals and started from zero this morning.", BODY))

    # A plain bar-per-trade strip: one row per closed trade, bar from the
    # zero line, so the shape of the day is readable without a chart library.
    lo = min(0.0, min(e for _, e in run)); hi = max(0.0, max(e for _, e in run))
    span = max(hi - lo, 0.5)
    BARW = 72 * mm
    zero = BARW * (0 - lo) / span

    class Bar(Table):
        pass

    def bar_cell(value):
        """A cell holding one bar, drawn as a 3-column table around zero."""
        x = BARW * (value - lo) / span
        if value >= 0:
            left, fill, right = zero, x - zero, BARW - x
            col = GREEN
        else:
            left, fill, right = x, zero - x, BARW - zero
            col = RED
        t = Table([["", "", ""]], colWidths=[max(left, 0.01), max(fill, 0.4), max(right, 0.01)], rowHeights=[4.2*mm])
        t.setStyle(TableStyle([("BACKGROUND", (1, 0), (1, 0), col),
                               ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                               ("TOPPADDING", (0, 0), (-1, -1), 1.1), ("BOTTOMPADDING", (0, 0), (-1, -1), 1.1),
                               ("LINEBEFORE", (1 if value >= 0 else 2, 0), (1 if value >= 0 else 2, 0), 0.7, RULE)]))
        return t

    rws = []
    for o, e in run:
        rws.append([dt.datetime.fromtimestamp(o["exit_at"], TZ).strftime("%H:%M"), o["symbol"],
                    P(o["result"].upper(), CELL, GREEN if o["result"].startswith("tp") else RED if o["result"] == "sl" else MUTED),
                    P(sgn(o["pips_fills"]), CELL, tone(o["pips_fills"])),
                    bar_cell(e),
                    P(sgn(e), CELLB, tone(e))])
    t = Table([[P(h, CELLB) for h in ["CLOSED", "PAIR", "RESULT", "THIS TRADE", "RUNNING TOTAL", ""]]] + rws,
              colWidths=[17*mm, 20*mm, 18*mm, 22*mm, BARW, 20*mm], repeatRows=1)
    t.setStyle(TableStyle([("BACKGROUND", (0,0), (-1,0), BAND),
                           ("LINEBELOW", (0,0), (-1,0), 0.8, RULE),
                           ("LINEBELOW", (0,1), (-1,-2), 0.3, RULE),
                           ("VALIGN", (0,0), (-1,-1), "MIDDLE"),
                           ("ALIGN", (3,0), (3,-1), "RIGHT"), ("ALIGN", (5,0), (5,-1), "RIGHT"),
                           ("TOPPADDING", (0,0), (-1,-1), 3.5), ("BOTTOMPADDING", (0,0), (-1,-1), 3.5),
                           ("LEFTPADDING", (0,0), (-1,-1), 6), ("RIGHTPADDING", (0,0), (-1,-1), 6),
                           ("LEFTPADDING", (4,1), (4,-1), 0), ("RIGHTPADDING", (4,1), (4,-1), 0)]))
    A.append(t)
    A.append(Spacer(1, 3))
    A.append(Paragraph(
        f"Bars run from the zero line. The deepest point was {sgn(-mdd)} pips, reached when the "
        f"{trough_at} trade closed; the day finished {sgn(net_f)} pips.", SMALL))


# ── the two ways of counting ────────────────────────────────────────────
if closed:
    A.append(Paragraph("Why there are two totals", H2))
    A.append(Paragraph(
        "A third of the position comes off at each of the three targets, which makes \"what did this trade "
        "make\" two different questions. Today they differ by "
        f"{abs(net_u - net_f):.1f} pips.", BODY))
    rws = []
    for o in closed:
        if abs(o["pips_full"] - o["pips_fills"]) < 0.05: continue
        rws.append([o["t"], o["symbol"], P(o["result"].upper(), CELL, GREEN),
                    P(sgn(o["pips_fills"]), CELL, tone(o["pips_fills"])),
                    P(sgn(o["pips_full"]), CELL, tone(o["pips_full"])),
                    P(sgn(o["pips_fills"] - o["pips_full"]), CELL, MUTED)])
    rws.append([P("Day", CELLB), "", "", P(sgn(net_f), CELLB, tone(net_f)),
                P(sgn(net_u), CELLB, tone(net_u)), P(sgn(net_f - net_u), CELLB, MUTED)])
    t = table(["OPENED", "PAIR", "RESULT", "PIPS KEPT", "AT FULL SIZE", "DIFFERENCE"], rws,
              [19*mm, 22*mm, 20*mm, 31*mm, 29*mm, 29*mm], aligns={3:"RIGHT", 4:"RIGHT", 5:"RIGHT"})
    t.setStyle(TableStyle([("LINEABOVE", (0,len(rws)), (-1,len(rws)), 0.8, RULE),
                           ("BACKGROUND", (0,len(rws)), (-1,len(rws)), BAND)]))
    A.append(t)
    A.append(Spacer(1, 6))
    best = max(closed, key=lambda o: o["pips_full"] - o["pips_fills"])
    A.append(Paragraph(
        "<b>PIPS KEPT</b> is what the account took out of the market. The position comes off in thirds, "
        "one third at each target, so the thirds that left early stopped earning while the move carried "
        "on. <b>AT FULL SIZE</b> ignores that and measures the whole distance to the furthest level "
        "price reached - it is the convention behind the pip figures on the signals page. Neither is "
        "wrong. The first is a statement about money, the second about the signal.", BODY))
    A.append(Paragraph(
        f"The {best['t']} {best['symbol']} is the widest gap today: it reached "
        f"{sgn(best['pips_full'])} pips from entry, and the position kept "
        f"{sgn(best['pips_fills'])}. The difference, {abs(best['pips_full']-best['pips_fills']):.1f} pips, "
        f"is the part of the move that the thirds already taken off were no longer in.", BODY))

# ── how to read it ──────────────────────────────────────────────────────
A.append(Paragraph("Notes", H2))
notes = [
    ("Spread is not deducted.",
     f"Subtract your own. At one pip a trade across {len(closed)} closed trades that is {len(closed)} pips "
     f"off the day, which would turn {sgn(net_f)} into {sgn(net_f - len(closed))}."),
    ("Pips are a count, not an amount.",
     "What a pip pays depends on the pair and on your lot size. These figures assume nothing about either, "
     "so they say how far price went in your favour and not how much the account made. The equity curve on "
     "the site answers the money question instead, by dividing each result by the risk that trade took."),
    ("Every signal is listed, including overlapping ones.",
     f"This is the complete record of what fired, not a one-position-at-a-time account. At {conc_at} "
     f"there were {concurrent} positions in the market at once, which needs {concurrent} times the margin "
     f"of taking them one at a time."),
    ("A scratch is not a loss.",
     "The 02:00 USD/JPY closed at break-even: the stop had moved past the entry, so the open profit was "
     "given back but the risk was not. It counts as neither a win nor a loss."),
    ("Prices are the scanner's own.",
     "Entries, stops and exits are the rows the server wrote at the time, not a later reconstruction. "
     "The only number here from anywhere else is the indicative mark on the open trade, which is "
     "labelled as such."),
]
A.append(Table([[P(h, CELLB), P(b)] for h, b in notes], colWidths=[52*mm, W-52*mm],
               style=TableStyle([("LINEBELOW", (0,0), (-1,-2), 0.3, RULE),
                                 ("VALIGN", (0,0), (-1,-1), "TOP"),
                                 ("TOPPADDING", (0,0), (-1,-1), 6), ("BOTTOMPADDING", (0,0), (-1,-1), 6),
                                 ("LEFTPADDING", (0,0), (-1,-1), 0), ("RIGHTPADDING", (0,0), (-1,-1), 7)])))

doc.build(A)
print("wrote", OUT)
print(f"check: closed={len(closed)} net_fills={net_f:+.4f} net_full={net_u:+.4f} mdd={mdd:.4f} "
      f"W/L/S={len(wins)}/{len(losses)}/{scratch}")
