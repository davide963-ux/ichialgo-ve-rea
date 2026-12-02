-- When each target filled, so a period can be credited with what happened
-- INSIDE it.
--
-- THE PROBLEM THIS SOLVES
-- ───────────────────────
-- /stats_daily counted a trade only once exit_at was set, so a position that
-- banked TP1 on Monday and was still running contributed nothing to Monday
-- at all. Its +22 pips were real -- that third is closed and out of the
-- market -- and the day's figures did not show them.
--
-- Crediting the day a target banks needs to know WHEN it banked, and the row
-- carried no such time: bar_time is the entry and exit_at is the close. A
-- single `banked_at` column is not enough either, because a trade that banks
-- TP1 on Monday and TP2 on Tuesday would overwrite Monday's time and Tuesday
-- could no longer work out what it had already been credited with. So the
-- time is stored PER TARGET.
--
-- SHAPE
-- ─────
-- An array parallel to `targets`: one slot per target, null until that one
-- fills, epoch seconds when it does. Parallel rather than a list of times
-- because the index IS which target it was, and a bare list would lose that
-- the moment a reader wanted the distance it banked.
alter table signals add column if not exists target_times jsonb;

-- WHAT IS BACKFILLED, AND WHAT IS DELIBERATELY NOT
-- ────────────────────────────────────────────────
-- Only trades that are still OPEN and have banked something. They have no
-- recorded time for it, so their pips are filed under their entry bar: one
-- date that is certainly not in the future and is the only one this row can
-- honestly supply. Their remaining targets stay null and are stamped
-- properly by the first scan that sees them fill.
--
-- CLOSED rows are left alone on purpose. Giving them times would move
-- historical pips from the day each trade closed to the day each target
-- banked, which would rewrite every past day and week this system has
-- already reported. With target_times null they behave exactly as before:
-- the whole result is credited to the period holding exit_at.
update signals
   set target_times = (
         select jsonb_agg(
                  case when i <= targets_hit
                       then to_jsonb(extract(epoch from bar_time)::double precision)
                       else 'null'::jsonb
                  end order by i)
           from generate_series(1, jsonb_array_length(targets)) as i
       )
 where result = 'open'
   and target_times is null
   and targets is not null
   and coalesce(targets_hit, 0) > 0;
