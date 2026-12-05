-- Operator settings the SCANNER reads, changeable without a deploy.
--
-- WHY A TABLE AND NOT AN ENVIRONMENT VARIABLE
-- ───────────────────────────────────────────
-- The first thing this holds is which entries may open a trade, so that the
-- Kumo breakout and the Kijun/Tenkan pullback can be switched on and off
-- and measured apart. An environment variable would mean a redeploy per
-- change, which is not a switch -- and the thing being tested is a hypothesis
-- someone wants to flip at the end of a session and look at on Monday.
--
-- Key/value rather than a column per setting: these are operator knobs, not
-- domain data, and every one of them would otherwise be a migration. What
-- the values MEAN is decided in one place in the application
-- (server/settings.mjs), which is where the validation lives too, because a
-- jsonb column will store any shape at all.
create table if not exists settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

-- No seed row. Absent means "the defaults in the code", which is the only
-- answer that cannot drift from them: seeding a copy here would leave two
-- places claiming to say what the system does by default, and they would
-- disagree the first time a default changed.
