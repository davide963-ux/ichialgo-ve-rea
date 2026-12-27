-- The candles the last scan used, one row per pair.
--
-- The scanner downloads them every five minutes anyway. Keeping the latest
-- copy lets the website go on showing real prices when its own Twelve Data
-- keys run out, instead of an error. Overwritten in place, so it never grows.
create table if not exists price_snapshots (
  symbol     text primary key,
  timeframe  text not null,
  candles    jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table price_snapshots enable row level security;
