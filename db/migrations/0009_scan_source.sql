-- Which trigger actually ran the scan.
--
-- WHY THIS COLUMN EXISTS
-- ─────────────────────
-- The scheduled GitHub Actions workflow is cron'd every 15 minutes but
-- measured, over the first 81 hours of real scheduling, at one delivered run
-- every 7.4 hours — GitHub queues scheduled runs at low priority and drops
-- them under load. The fix is a second, external trigger posting to the same
-- endpoint with SCANNER_TOKEN, keeping Actions as the free backstop.
--
-- With two triggers on one endpoint, "is the scanner running often enough?"
-- splits into "which of the two is delivering, and how often?" — and that is
-- not answerable without recording, per run, who asked for it. The run log
-- already stored when and what; this stores who.
--
-- It is nullable with no default on purpose. Rows written before this column
-- existed genuinely do not know their source, and backfilling them with a
-- guess would turn "unknown" into a measurement.
alter table scanner_runs add column if not exists source text;

-- The staleness read is "the most recent run, overall" and the existing
-- started_at index serves it. This one answers "how often is each trigger
-- actually delivering", which is the question the column was added for.
create index if not exists scanner_runs_source_idx on scanner_runs (source, started_at desc);
