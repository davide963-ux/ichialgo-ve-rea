-- Remove USD/CAD and USD/CHF from the record entirely. Requested: those two
-- pairs are gone, take their data off the site with them.
--
-- WHY THEY WERE STILL HERE
--
-- USD/CAD was delisted on 2026-12-03 and USD/CHF on 2026-12-10, both for
-- losing money while every other pair made it. Delisting stopped the scanner
-- trading them but deliberately left their rows in place: at the time the
-- argument was that a real observation is worth keeping even once the pair
-- is not traded, and that /pair/USDCAD should keep answering.
--
-- That argument does not survive contact with the numbers people actually
-- read. Every total on the site is a total over the signals table, so two
-- retired pairs kept dragging the published figures down: -118.1 pips of the
-- running total, and 23 of 114 rows. The session breakdown in the admin page
-- made it plain — its New York column was the worst of the five and a third
-- of it was pairs nobody trades any more. A figure that mixes the live book
-- with two abandoned experiments answers no question anyone is asking.
--
-- WHAT GOES WITH THEM
--
-- Everything on the site reads this one table, so this is the whole job:
-- /history, /equity, the pair pages, the admin session breakdown and its
-- CSVs, the Telegram /stats commands and the results image all lose these
-- rows at once. src/config/pairs.ts drops RETIRED_PAIRS in the same change,
-- so the two slugs stop resolving and /pair/USDCAD is a 404 rather than an
-- empty page.
--
-- No open trade is affected: both pairs were fully resolved before this ran
-- (checked against /api/signals on 2026-12-12 — 23 rows, none 'open'). Had
-- one been open, deleting it would have stranded a live position with no row
-- to resolve against, so this migration leaves open rows alone and the count
-- below would have shown it.
--
-- THE ROWS ARE COPIED BEFORE THEY GO
--
-- Same as 0008: a delete against production is not undoable and "remove it"
-- is a decision that is easy to want back. The copy is never read by
-- anything. To be rid of it for good:
--
--   drop table signals_retired_pairs_2026_12_12;
--
-- Written as a migration because that is the only machinery that reaches the
-- production database on a deploy, and because schema_migrations guarantees
-- it runs exactly once.

create table if not exists signals_retired_pairs_2026_12_12 as
  select * from signals where symbol in ('USD/CAD', 'USD/CHF');

delete from signals where symbol in ('USD/CAD', 'USD/CHF') and result <> 'open';
