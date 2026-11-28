-- A signal now drops THREE take-profits and one stop.
--
-- WHY THE RESULT COLUMN NEEDED NEW VALUES RATHER THAN A FLAG
--
-- With one target a trade won or lost. With three it can bank a third of the
-- position at the first, a second third at the next, and have the remainder
-- stopped — and none of "won", "lost" or "partially won" describes that
-- usefully. What a reader wants is HOW FAR it got, so the result records
-- exactly that: 'tp1', 'tp2' or 'tp3'.
--
-- All three are WINS. A trade that reached tp1 took money out of the market,
-- and the remainder coming off at the stop does not undo it. The old single
-- 'tp' stays in the constraint because rows written before this change used
-- it and they are real observations of a different rule.
--
-- `targets` holds the three prices as they were set at entry, and
-- `targets_hit` how many filled. Both are part of the ticket the trade was
-- taken with, so both are stored rather than recomputed from today's config
-- — the same reason stop_loss and break_even are columns.
--
-- `take_profit` keeps its meaning: the FURTHEST target. Rows written before
-- this change have it and no `targets`, which reads correctly as "this trade
-- ran to a single target", because it did.

alter table signals
  add column if not exists targets     jsonb,
  add column if not exists targets_hit smallint;

alter table signals
  drop constraint if exists signals_result_check;

alter table signals
  add constraint signals_result_check
  check (result in ('open', 'tp', 'tp1', 'tp2', 'tp3', 'sl', 'be', 'nofill', 'expired'));
