-- Wipe every stored signal. Requested: start Monday with nothing open.
--
-- WHY THERE WAS ANYTHING TO WIPE
--
-- Until one-trade-per-pair landed, the scanner wrote EVERY signal in its
-- lookback window as its own open trade, so a busy pair accumulated several
-- at once — EUR/USD worst of all. Those rows are open for no reason anyone
-- would recognise: they were never positions a person would have held, and
-- the resolver keeps carrying them because their entry bars are still inside
-- the candle window. They also distort the first thing the signals page
-- shows, which is each pair's recent results.
--
-- They cannot be repaired into something meaningful either. They were taken
-- under a different rule set — one target instead of three, no break-even
-- stop, several positions per pair — so their tickets and their outcomes
-- answer a question that is no longer being asked.
--
-- THE ROWS ARE COPIED BEFORE THEY GO
--
-- A delete against production is not undoable, and "wipe it" is a decision
-- that is easy to want back a day later. So the table is snapshotted first.
-- Nothing reads the copy; it exists only so the choice is reversible. To be
-- rid of it for good:
--
--   drop table signals_archive_2026_11_28;
--
-- Written as a migration because that is the only machinery that reaches the
-- production database on a deploy, and because schema_migrations guarantees
-- it runs exactly once — a wipe that re-ran on every deploy would quietly
-- delete the fresh history as fast as the scanner wrote it.

create table if not exists signals_archive_2026_11_28 as
  select * from signals;

delete from signals;
