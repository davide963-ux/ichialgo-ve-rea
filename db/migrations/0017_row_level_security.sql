-- Close the tables to Supabase's public Data API.
--
-- Supabase serves the public schema over REST to anyone holding the project's
-- publishable key. Row level security with no policies refuses every such
-- request. The app connects as the table owner, which is not subject to it,
-- so nothing the app does changes. On Neon this is inert.
alter table if exists signals enable row level security;
alter table if exists scanner_runs enable row level security;
alter table if exists settings enable row level security;
alter table if exists push_subs enable row level security;
alter table if exists schema_migrations enable row level security;
alter table if exists signals_archive_2026_11_28 enable row level security;
alter table if exists signals_retired_pairs_2026_12_12 enable row level security;
