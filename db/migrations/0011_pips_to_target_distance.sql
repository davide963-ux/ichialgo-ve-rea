-- Re-credit scaled-out trades with the distance they actually reached.
--
-- WHAT WAS WRONG
-- ──────────────
-- Pips were weighted by the slice each fill closed. A EUR/USD short whose
-- first target sat 22 pips away was credited 7.3 when that target banked,
-- because a third of the position had come off. That is correct portfolio
-- arithmetic and the wrong answer to the question anyone asks of a signal:
-- price moved 22 pips in its favour and reached the level, so the trade
-- made 22. A trade that reaches TP3 made the distance to TP3 -- 66 pips on
-- that ticket -- not 132 and not 44.
--
-- WHICH ROWS THIS TOUCHES, AND WHY ONLY THOSE
-- ───────────────────────────────────────────
-- Only rows that banked at least one target. With nothing banked, the stop
-- or the break-even closed the WHOLE remaining position -- a fraction of
-- one -- so the weighted figure already equals the full distance and those
-- rows are right as they stand. Rows from before scaling out existed had a
-- single target and the same property. Touching them would rewrite correct
-- history for no reason.
--
-- Every input is on the row, so nothing here depends on candles that may no
-- longer be in any window: the entry, the stored targets, and the pair's
-- own pip size, which is 0.01 for a yen cross and 0.0001 for the rest.
update signals
   set result_pips = (
         case when direction = 'LONG'
              then (targets->>(targets_hit - 1))::double precision - entry
              else entry - (targets->>(targets_hit - 1))::double precision
         end
       ) / (case when symbol like '%JPY%' then 0.01 else 0.0001 end)
 where result in ('tp1', 'tp2', 'tp3')
   and coalesce(targets_hit, 0) > 0
   and targets is not null
   and jsonb_array_length(targets) >= targets_hit
   and entry is not null;

-- Open trades keep their progress, but their pip figure was computed the old
-- way. Clearing it lets the next scan write the correct one: advanceTrade
-- fills a null silently, without re-announcing a target already reported.
update signals
   set banked_pips = null
 where result = 'open';
