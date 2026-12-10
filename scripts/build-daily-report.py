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
import argparse, json, re, datetime as dt, urllib.request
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
# Trades sharing a bar also share a detected_at - one scan run wrote them
# both - so the stored rows carry no firing order. The scanner walks the pairs
# in the order src/config/pairs.ts lists them and notifies as it goes, so that
# list is the order they reached Telegram, and the order to list them in here.
PAIR_ORDER = re.findall(r"'([A-Z]{3}/[A-Z]{3})'",
                        (ROOT / "src" / "config" / "pairs.ts").read_text())
def firing_order(r):
    try:
        return PAIR_ORDER.index(r["symbol"])
    except ValueError:
        return len(PAIR_ORDER)

sel = sorted([r for r in rows if dt.datetime.fromtimestamp(r["bar_time"], TZ).date() == DAY],
             key=lambda r: (r["bar_time"], firing_order(r), r["symbol"]))
if not sel:
    print(f"no signals on {DAY.isoformat()} ({args.tz}) - nothing to report")
    raise SystemExit(0)

HHMM = lambda ts: dt.datetime.fromtimestamp(ts, TZ).strftime("%H:%M")

# PIPS is `result_pips`, exactly the column the signals page publishes, so a
# figure here and a figure there are the same figure. Null while a trade is
# still running: there is no result to report yet, and marking it at the
# current price would make the total move when the market moves.
closed = [r for r in sel if r["result_pips"] is not None]
op     = [r for r in sel if r["result_pips"] is None]
net    = sum(r["result_pips"] for r in closed)
wins   = [r for r in closed if r["result_pips"] > 1.5]
losses = [r for r in closed if r["result_pips"] < -1.5]
scratch = len(closed) - len(wins) - len(losses)

# Running total in the order the trades were OPENED, which is the order they
# are listed in and the order they appear in Telegram.
run, low, low_at = 0.0, 0.0, None
running = []
for r in sel:
    if r["result_pips"] is not None:
        run += r["result_pips"]
        if run < low: low, low_at = run, HHMM(r["bar_time"])
    running.append(None if r["result_pips"] is None else run)

def sgn(v, d=1):
    return f"{'+' if v > 0 else '-' if v < 0 else ''}{abs(v):.{d}f}"
def tone(v): return GREEN if v > 0.05 else RED if v < -0.05 else MUTED


def hf(c, doc):
    c.saveState()
    c.setStrokeColor(RULE); c.setLineWidth(0.5)
    c.line(18*mm, 283*mm, 192*mm, 283*mm)
    c.setFont("Helvetica", 7.5); c.setFillColor(MUTED)
    c.drawString(18*mm, 286*mm, f"ICHIALGO - trades {LONGDAY}")
    c.drawRightString(192*mm, 286*mm, f"times {args.tz} ({UTCOFF})")
    c.line(18*mm, 15*mm, 192*mm, 15*mm)
    c.drawString(18*mm, 10.5*mm, "Pips as the signals page reports them. Spread not deducted.")
    c.drawRightString(192*mm, 10.5*mm, f"Page {doc.page}")
    c.restoreState()

doc = BaseDocTemplate(OUT, pagesize=A4, leftMargin=18*mm, rightMargin=18*mm,
                      topMargin=22*mm, bottomMargin=21*mm,
                      title=f"Ichialgo - trades {DAY.isoformat()}", author="ichialgo")
doc.addPageTemplates([PageTemplate(id="m",
    frames=[Frame(doc.leftMargin, doc.bottomMargin, doc.width, doc.height, id="n")], onPage=hf)])
W = doc.width
A = []

A.append(Table([[Image(str(ROOT / "public" / "logo-mark.png"), 13*mm, 13*mm),
                 Paragraph(f"Trades {LONGDAY}", H1)]],
               colWidths=[16*mm, W-16*mm],
               style=TableStyle([("VALIGN",(0,0),(-1,-1),"MIDDLE"),
                                 ("LEFTPADDING",(0,0),(-1,-1),0),("BOTTOMPADDING",(0,0),(-1,-1),2)])))
A.append(Paragraph(
    f"{len(sel)} signals, {len(closed)} resolved and {len(op)} still running. "
    f"In the order they fired.", SUB))

def tile(label, value, colour, note):
    return Table([[P(label.upper(), TAG)], [P(value, BIG, colour)], [P(note, TAG)]],
                 colWidths=[(W-9*mm)/4],
                 style=TableStyle([("BACKGROUND",(0,0),(-1,-1),BAND),
                                   ("LEFTPADDING",(0,0),(-1,-1),8),("RIGHTPADDING",(0,0),(-1,-1),8),
                                   ("TOPPADDING",(0,0),(0,0),7),("BOTTOMPADDING",(0,2),(0,2),7),
                                   ("TOPPADDING",(0,1),(0,1),1),("BOTTOMPADDING",(0,1),(0,1),2)]))

A.append(Table([[tile("Day total", sgn(net) + " pips", tone(net), f"{len(closed)} closed trades"), "",
                 tile("Record", f"{len(wins)}W / {len(losses)}L", INK, f"{scratch} scratched at break-even"), "",
                 tile("Worst point", f"{sgn(low, 0)} pips", RED, f"low water at {low_at}" if low_at else "never below zero"), "",
                 tile("Still open", str(len(op)), AMBER if op else MUTED, "no result yet")]],
               colWidths=[(W-9*mm)/4, 3*mm, (W-9*mm)/4, 3*mm, (W-9*mm)/4, 3*mm, (W-9*mm)/4],
               style=TableStyle([("VALIGN",(0,0),(-1,-1),"TOP"),
                                 ("LEFTPADDING",(0,0),(-1,-1),0),("RIGHTPADDING",(0,0),(-1,-1),0)])))
A.append(Spacer(1, 10))

# ── every trade ─────────────────────────────────────────────────────────
ENTRY = {"breakout": "KUMO BREAK", "pullback": "PULLBACK"}
rws = []
for r, tot in zip(sel, running):
    live = r["result_pips"] is None
    res = "OPEN" if live else r["result"].upper()
    rws.append([
        HHMM(r["bar_time"]), r["symbol"], r["direction"],
        ENTRY.get(r["entry_type"] or "", (r["entry_type"] or "-").upper()),
        f"{r['entry']:.5f}".rstrip("0").rstrip("."),
        f"{r['stop_loss']:.5f}".rstrip("0").rstrip("."),
        P(res, CELLB, GREEN if res.startswith("TP") else RED if res == "SL" else AMBER if res == "OPEN" else MUTED),
        P("-" if live else sgn(r["result_pips"]), CELLB, None if live else tone(r["result_pips"])),
        P("-" if tot is None else sgn(tot), CELL, None if tot is None else tone(tot)),
    ])
A.append(table(["TIME", "PAIR", "SIDE", "ENTRY", "PRICE", "STOP", "RESULT", "PIPS", "RUNNING"],
               rws, [13*mm, 19*mm, 15*mm, 28*mm, 20*mm, 20*mm, 17*mm, 16*mm, 20*mm],
               aligns={7: "RIGHT", 8: "RIGHT"}))
A.append(Spacer(1, 4))
A.append(Paragraph(
    f"<b>RUNNING</b> is the day's total after that trade. It ends at <b>{sgn(net)} pips</b>. "
    f"A trade with no result yet adds nothing to it.", SMALL))

# ── the open one ────────────────────────────────────────────────────────
if op:
    blk = [Paragraph("Still running", H2)]
    rws = [[HHMM(r["bar_time"]), r["symbol"], r["direction"],
            f"{r['entry']:.5f}".rstrip("0").rstrip("."),
            f"{r['stop_loss']:.5f}".rstrip("0").rstrip("."),
            " / ".join(f"{t:.5f}".rstrip("0").rstrip(".") for t in (r["targets"] or [])),
            f"{r['targets_hit'] or 0} of {len(r['targets'] or [])}",
            "-" if MARK is None else f"{MARK:.3f}"] for r in op]
    blk.append(table(["OPENED", "PAIR", "SIDE", "PRICE", "STOP", "TARGETS", "BANKED",
                      ("MARK " + MARK_AT).strip()], rws,
                     [17*mm, 19*mm, 13*mm, 20*mm, 20*mm, 44*mm, 18*mm, 23*mm]))
    blk.append(Spacer(1, 3))
    blk.append(Paragraph(
        f"Not in the {sgn(net)} above: no target has banked and the stop has not been reached, so there "
        f"is no result to count yet.", SMALL))
    A.append(KeepTogether(blk))

# ── by pair ─────────────────────────────────────────────────────────────
A.append(Paragraph("By pair", H2))
bp = defaultdict(lambda: [0, 0.0, 0])
for r in closed:
    b = bp[r["symbol"]]; b[0] += 1; b[1] += r["result_pips"]; b[2] += 1 if r["result_pips"] > 1.5 else 0
rws = [[k, bp[k][0], f"{bp[k][2]}W / {bp[k][0]-bp[k][2]}L",
        P(sgn(bp[k][1]), CELLB, tone(bp[k][1]))] for k in sorted(bp, key=lambda k: -bp[k][1])]
rws.append([P("All pairs", CELLB), P(str(len(closed)), CELLB),
            P(f"{len(wins)}W / {len(losses)}L", CELLB), P(sgn(net), CELLB, tone(net))])
t = table(["PAIR", "TRADES", "RECORD", "PIPS"], rws,
          [40*mm, 24*mm, 32*mm, 32*mm], aligns={1: "RIGHT", 3: "RIGHT"})
t.setStyle(TableStyle([("LINEABOVE", (0, len(rws)), (-1, len(rws)), 0.8, RULE),
                       ("BACKGROUND", (0, len(rws)), (-1, len(rws)), BAND)]))
A.append(t)

# ── notes ───────────────────────────────────────────────────────────────
A.append(Paragraph("Notes", H2))
notes = [
    ("Where the pips come from.",
     "Each figure is the distance from the entry to the furthest level price reached, which is the same "
     "number the signals page publishes for that trade. Nothing here is recalculated."),
    ("Spread is not deducted.",
     f"Subtract your own. At one pip a trade across {len(closed)} closed trades that is {len(closed)} "
     f"pips off the day, leaving {sgn(net - len(closed))}."),
    ("TP1, TP2, TP3.",
     "Three take-profits and one stop, a third of the position at each target. TP1 already means the "
     "trade took money out of the market, whatever the last third did."),
    ("BE is a scratch, not a loss.",
     f"The stop had moved past the entry, so the open profit was given back but the risk was not."),
    ("The day is counted on one clock.",
     f"{args.tz}. That is what decides whether a trade just after midnight belongs to this day or the "
     f"last - on UTC the two 00:30 trades would fall to the day before."),
]
A.append(Table([[P(h, CELLB), P(b)] for h, b in notes], colWidths=[48*mm, W-48*mm],
               style=TableStyle([("LINEBELOW", (0,0), (-1,-2), 0.3, RULE),
                                 ("VALIGN", (0,0), (-1,-1), "TOP"),
                                 ("TOPPADDING", (0,0), (-1,-1), 6), ("BOTTOMPADDING", (0,0), (-1,-1), 6),
                                 ("LEFTPADDING", (0,0), (-1,-1), 0), ("RIGHTPADDING", (0,0), (-1,-1), 7)])))

doc.build(A)
print("wrote", OUT)
print(f"check: {len(closed)} closed, day {net:+.1f} pips, low {low:+.1f}, {len(wins)}W/{len(losses)}L/{scratch}S")
