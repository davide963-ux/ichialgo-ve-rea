/**
 * Neon Postgres access for the signal history.
 *
 *   GitHub Actions ──POST /api/scan──▶ scanner ──┬─▶ recordSignals()
 *                                                └─▶ resolveTrade()
 *   browser ────────GET /api/signals──▶ recentSignals()
 *
 * WHY NEON AND WHY THE HTTP DRIVER
 * ────────────────────────────────
 * The scanner is a serverless function that wakes, does a few hundred
 * milliseconds of work and dies. A pooled TCP connection is the wrong shape
 * for that — every cold start pays a handshake, and idle instances hold
 * connections the database then has to reclaim. `neon()` is a one-shot HTTPS
 * request per statement: no pool, no teardown, nothing to leak between
 * invocations.
 *
 * The cost is that each statement is its own round trip, so this module batches
 * deliberately (one multi-row insert, not one insert per signal) rather than
 * looping over single statements.
 *
 * WHY EVERY FUNCTION TOLERATES AN UNCONFIGURED DATABASE
 * ────────────────────────────────────────────────────
 * DATABASE_URL is absent in local development and in any deployment where the
 * history has not been set up yet. The app's job is to show live signals; the
 * history is an addition to it. So a missing database degrades the history to
 * empty and leaves everything else working, rather than taking the site down.
 * `isConfigured()` is the one thing callers check.
 */
import { neon } from '@neondatabase/serverless';
import pg from 'pg';

let cached = null;
let cachedUrl = null;

/**
 * How a connection string becomes a query function. Swappable, and that is
 * not a test backdoor — it is the only way this file's SQL gets executed
 * before production.
 *
 * `neon()` speaks HTTP to Neon's own proxy. It cannot be pointed at an
 * ordinary Postgres server, so without this seam every statement below would
 * first run for real against the live database, and a typo in a column name
 * would surface as a failed scan rather than as a failed test. db.test.mjs
 * installs a driver backed by a local Postgres and exercises all of it.
 *
 * Anything installed here must match neon()'s shape: a tagged template that
 * resolves to an ARRAY OF ROWS (not a { rows } wrapper), carrying a `.query`
 * method for raw multi-statement text.
 */
let driver = defaultDriver;

/**
 * Which database this deployment uses.
 *
 * DATABASE_URL is owned by Vercel's Neon integration and cannot simply be
 * edited there. SUPABASE_DATABASE_URL wins when it is set, so moving over is
 * adding one variable and moving back is deleting it.
 */
export function databaseUrl(env = process.env) {
  return env.SUPABASE_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
}

/**
 * node-postgres options for a non-Neon host.
 *
 * ONE CONNECTION, USED ONCE. A serverless instance is frozen between
 * requests and a socket kept across the freeze comes back dead, which shows
 * up as a query hanging until the function times out. Supabase's transaction
 * pooler makes a fresh connection cheap, so paying for one per statement buys
 * the same nothing-to-leak shape neon() has.
 *
 * TLS is forced for anything that is not this machine: pg does not encrypt
 * unless told to. `sslmode` is dropped from the URL because pg lets it
 * override the `ssl` object, and reads `require` as "verify against the
 * system CAs", which Supabase's own CA is not in. The result is encrypted
 * but does not verify the server's certificate.
 */
export function poolOptions(url) {
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  u.searchParams.delete('sslmode');
  return {
    connectionString: u.toString(),
    ssl: local ? false : { rejectUnauthorized: false },
    max: 1,
    maxUses: 1,
    connectionTimeoutMillis: 10_000,
    query_timeout: 20_000,
    allowExitOnIdle: true,
  };
}

/**
 * neon() for a Neon host, node-postgres for any other.
 *
 * `neon()` is an HTTPS client for Neon's own query proxy and cannot speak to
 * an ordinary Postgres server, Supabase's or a local one. The pg branch is
 * wrapped to look exactly like it: a tagged template resolving to an array of
 * rows, with `.query` for raw text.
 */
function defaultDriver(url) {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    // An unparseable URL is neon()'s problem to report, not this function's.
  }
  if (host === '' || host.endsWith('.neon.tech')) return neon(url);

  const pool = new pg.Pool(poolOptions(url));
  // Without a listener, an idle connection dropping takes the process down.
  pool.on('error', (err) => console.error('database pool:', err.message));
  const tagged = (strings, ...values) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''), '');
    return pool.query(text, values).then((r) => r.rows);
  };
  tagged.query = (text, params = []) => pool.query(text, params).then((r) => r.rows);
  return tagged;
}

/** A client for one specific URL, outside the memoised one. For scripts/copy-database.mjs. */
export const connect = (url) => defaultDriver(url);

/** Install a different driver. Returns the previous one, so tests can restore it. */
export function setDriver(next) {
  const prev = driver;
  driver = next;
  resetClient();
  return prev;
}

/** True when a connection string is present. Callers branch on this. */
export function isConfigured(env = process.env) {
  return databaseUrl(env).length > 0;
}

/**
 * The tagged-template query function, memoised per URL.
 *
 * Memoised because a warm serverless instance serves many requests and
 * re-parsing the connection string each time is pure waste; keyed by URL so a
 * test that swaps the variable is not served a stale client.
 */
function sql(env = process.env) {
  const url = databaseUrl(env);
  if (!url) throw new Error('DATABASE_URL is not set — the signal history is not configured.');
  if (cached && cachedUrl === url) return cached;
  cached = driver(url);
  cachedUrl = url;
  return cached;
}

/** Drop the memoised client. Tests use this; nothing in production needs it. */
export function resetClient() {
  cached = null;
  cachedUrl = null;
}

// ── schema ────────────────────────────────────────────────────────────────

/**
 * Split a .sql file into individual statements.
 *
 * WHY THIS EXISTS, WHICH IS NOT "TIDINESS"
 * ────────────────────────────────────────
 * Neon's HTTP driver sends each request as a single parse message, so it
 * accepts exactly ONE statement. Handing it a whole migration file fails with
 * 42601 — a plain syntax error, pointing at nothing useful.
 *
 * It is worth being precise about how that got shipped: the integration tests
 * run against a local Postgres through node-postgres, whose simple-query
 * protocol happily executes a multi-statement string. So the migration passed
 * every test and failed on the first real deploy. The lesson is in the code
 * now — `migrate` splits unconditionally, for every driver, so the tests
 * exercise the same one-statement-per-call path Neon will take.
 *
 * WHY NOT `text.split(';')`
 * ─────────────────────────
 * The migration defines a trigger function:
 *
 *     create function set_updated_at() ... as $$
 *     begin
 *       new.updated_at = now();     ← a semicolon INSIDE the body
 *       return new;                 ← and another
 *     end;
 *     $$;
 *
 * Splitting on `;` would cut that into four pieces, none of them valid. So
 * this walks the text and only treats `;` as a terminator at the top level —
 * outside dollar-quoted bodies ($$ or $tag$), string literals, quoted
 * identifiers, and comments.
 */
export function splitSql(text) {
  const out = [];
  let start = 0;
  let i = 0;
  /**
   * Has anything executable been seen since the last `;`?
   *
   * Tracked separately from "is the slice non-empty", because a file usually
   * ends with a trailing comment. Without this, that comment is emitted as a
   * final statement and sent to the server as an empty query.
   */
  let hasSql = false;

  /** Close off the statement ending at `end`, if it holds any SQL. */
  const flush = (end) => {
    if (hasSql) {
      const stmt = text.slice(start, end).trim();
      if (stmt) out.push(stmt);
    }
    hasSql = false;
  };

  while (i < text.length) {
    const c = text[i];

    // -- line comment
    if (c === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    // /* block comment */ — nests in Postgres, so count depth
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') (depth++, (i += 2));
        else if (text[i] === '*' && text[i + 1] === '/') (depth--, (i += 2));
        else i++;
      }
      continue;
    }
    // 'string literal' — '' is an escaped quote, not a terminator
    if (c === "'") {
      hasSql = true;
      i++;
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'") i += 2;
        else if (text[i] === "'") {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    // "quoted identifier" — same doubling rule
    if (c === '"') {
      hasSql = true;
      i++;
      while (i < text.length) {
        if (text[i] === '"' && text[i + 1] === '"') i += 2;
        else if (text[i] === '"') {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    // $$ ... $$ or $tag$ ... $tag$
    if (c === '$') {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(text.slice(i));
      if (tag) {
        hasSql = true;
        const close = text.indexOf(tag[0], i + tag[0].length);
        i = close === -1 ? text.length : close + tag[0].length;
        continue;
      }
    }
    if (c === ';') {
      flush(i);
      start = i + 1;
      i++;
      continue;
    }
    if (!/\s/.test(c)) hasSql = true;
    i++;
  }

  flush(text.length);
  return out;
}

/**
 * Apply any migration the database has not seen, in filename order.
 *
 * Statements run one at a time — see `splitSql` for why that is a hard
 * requirement and not a style choice. The file is only recorded as applied
 * after every one of its statements has succeeded, so a failure half way
 * leaves it un-recorded and the next run retries it. That is safe because the
 * files are written to be idempotent (`create table if not exists`,
 * `create or replace`, `drop trigger if exists`), so re-running the part that
 * already succeeded changes nothing.
 */
export async function migrate(files, env = process.env) {
  const q = sql(env);
  await q`create table if not exists schema_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`;

  const applied = new Set((await q`select name from schema_migrations`).map((r) => r.name));
  const ran = [];
  for (const { name, text } of files) {
    if (applied.has(name)) continue;
    for (const statement of splitSql(text)) {
      try {
        await q.query(statement);
      } catch (err) {
        // Name the file and show the statement: a bare 42601 from a 100-line
        // migration tells you nothing about where to look.
        const head = statement.length > 200 ? `${statement.slice(0, 200)}…` : statement;
        throw new Error(`${name}: ${err?.message || err}\n\nStatement:\n${head}`);
      }
    }
    await q`insert into schema_migrations (name) values (${name}) on conflict do nothing`;
    ran.push(name);
  }
  return ran;
}

/**
 * The strategies this app currently runs.
 *
 * Reads filter on this list, and it holds exactly one id, because exactly one
 * strategy is live. The table still carries rows from four retired rule sets —
 * 'ema50-touch', whose indicator columns 0002 dropped, and the three
 * selectable strategies 0004 superseded — and every one of them is a real
 * observation of a real bar. What they are not is comparable: each measured a
 * different rule, and two of them placed stops a different way, so pooling
 * them into one net-pips total would average unlike things and present the
 * result as this strategy's record.
 *
 * So they stay on disk and out of the reads. See db/migrations/0004.
 */
export const STRATEGIES = ['ichimoku'];

// ── writing ───────────────────────────────────────────────────────────────

/**
 * Insert signals, ignoring any the database already holds.
 *
 * ON CONFLICT DO NOTHING rather than an upsert, and that is the important
 * part. The id is deterministic per (strategy, symbol, timeframe, bar), and a
 * signal is a statement about a moment that has passed. If the scanner sees
 * the same bar again — it re-reads several recent bars every run, by design —
 * the second sighting must change nothing. In particular it must never
 * overwrite a row whose trade has since been resolved, which an upsert would
 * do the moment a lookback window reached back over a closed trade.
 *
 * Returns the IDS actually inserted, not a count, and that distinction is
 * load-bearing. `returning id` on a DO NOTHING insert reports only the rows
 * that genuinely went in, so this is the one authoritative answer to "what
 * is new?" — the detector cannot give it, because it re-derives the same
 * signals from the same lookback window on every run.
 *
 * The notifier is built on exactly this set. Hanging it off the detector
 * instead would re-announce up to a day of old signals every scan. See
 * server/notify.mjs.
 */
export async function recordSignals(rows, env = process.env) {
  if (rows.length === 0) return [];
  const q = sql(env);

  // One statement for the whole batch: each neon() call is an HTTPS round
  // trip, so a loop here would cost one per signal.
  const inserted = await q`
    insert into signals (
      id, strategy, symbol, timeframe, bar_time, detected_at, source,
      kumo, kijun, tenkan, senkou_a, senkou_b, senkou_ahead_a, senkou_ahead_b,
      distance_pips, range_pips, cloud_pips, entry_type, score, checks_total, checks,
      direction, entry, stop_loss, take_profit, targets, stop_pips, break_even, break_even_stop,
      result, exit_price, exit_at, bars_held, result_pips
    )
    select
      x.id, x.strategy, x.symbol, x.timeframe,
      to_timestamp(x.bar_time), to_timestamp(x.detected_at), x.source,
      x.kumo, x.kijun, x.tenkan, x.senkou_a, x.senkou_b, x.senkou_ahead_a, x.senkou_ahead_b,
      x.distance_pips, x.range_pips, x.cloud_pips, x.entry_type, x.score, x.checks_total, x.checks,
      x.direction, x.entry, x.stop_loss, x.take_profit, x.targets, x.stop_pips, x.break_even, x.break_even_stop,
      x.result, x.exit_price,
      case when x.exit_at is null then null else to_timestamp(x.exit_at) end,
      x.bars_held, x.result_pips
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(
      id text, strategy text, symbol text, timeframe text,
      bar_time double precision, detected_at double precision, source text,
      kumo text, kijun double precision, tenkan double precision,
      senkou_a double precision, senkou_b double precision,
      senkou_ahead_a double precision, senkou_ahead_b double precision,
      distance_pips double precision, range_pips double precision,
      cloud_pips double precision, entry_type text,
      score smallint, checks_total smallint, checks jsonb,
      direction text, entry double precision, stop_loss double precision,
      take_profit double precision, targets jsonb, stop_pips double precision,
      break_even double precision, break_even_stop double precision,
      result text, exit_price double precision, exit_at double precision,
      bars_held integer, result_pips double precision
    )
    on conflict (id) do nothing
    returning id`;
  return inserted.map((r) => String(r.id));
}

/**
 * Trades still running, oldest first, so the resolver works in order.
 *
 * Not filtered by strategy, deliberately. A trade opened by the retired
 * strategy still has a real stop and target, and leaving it at 'open' for
 * ever would make the open count a lie. The resolver only needs the ticket,
 * which every row has whatever produced it.
 */
export async function openTrades(env = process.env) {
  const q = sql(env);
  return q`
    select id, symbol, timeframe, direction, entry, stop_loss, take_profit, stop_pips,
           -- Needed to replay the break-even move when the trade is resolved.
           break_even, break_even_stop, targets, targets_hit,
           -- Not needed to resolve one, but the header card shows them.
           entry_type, banked_pips,
           -- Which targets are already timed, so advanceTrade can tell a
           -- slot it must stamp from one it must leave exactly as it is.
           target_times,
           -- Whether the break-even move has been recorded and announced.
           extract(epoch from break_even_at)::double precision as break_even_at,
           extract(epoch from bar_time)::double precision as bar_time,
           extract(epoch from detected_at)::double precision as detected_at
    from signals
    where result = 'open'
    order by bar_time asc`;
}

/**
 * Close a trade.
 *
 * NO STRATEGY FILTER, unlike every other read in this file, and that is
 * deliberate. An open trade is a commitment whatever rule produced it: it
 * has to be resolvable, or the open count grows for ever with positions
 * nothing is tracking, and it has to be visible in the header card, because
 * hiding a live position is worse than showing one from a retired rule.
 * db.test.mjs asserts it.
 *
 * `where result = 'open'` is what makes this safe to call from two scanner
 * invocations at once: whichever lands first closes the trade, the other
 * affects zero rows. Without the guard a late take-profit check could
 * overwrite a stop-out that already happened.
 */
export async function closeTrade(
  { id, result, exitPrice, exitAt, barsHeld, resultPips, targetsHit = null },
  env = process.env,
) {
  const q = sql(env);
  const rows = await q`
    update signals set
      result = ${result},
      exit_price = ${exitPrice},
      exit_at = ${exitAt === null ? null : new Date(exitAt * 1000).toISOString()},
      bars_held = ${barsHeld},
      targets_hit = ${targetsHit},
      result_pips = ${resultPips}
    where id = ${id} and result = 'open'
    returning id`;
  return rows.length > 0;
}

// ── reading ───────────────────────────────────────────────────────────────

/**
 * Newest first, for the history page. `symbol` null means every pair.
 *
 * `strategies` has a default but is not optional in spirit: the table holds
 * rows from four retired rule sets, and returning them alongside live ones
 * would invite the page to read a missing column as "the system had nothing
 * to say" rather than "this is a different strategy". See STRATEGIES.
 */
export async function recentSignals(
  { limit = 200, symbol = null, strategies = STRATEGIES } = {},
  env = process.env,
) {
  const q = sql(env);
  const capped = Math.min(Math.max(1, Number(limit) || 200), 1000);
  return q`
    select id, strategy, symbol, timeframe,
           extract(epoch from bar_time)::double precision   as bar_time,
           extract(epoch from detected_at)::double precision as detected_at,
           source, kumo, kijun, tenkan, senkou_a, senkou_b,
           senkou_ahead_a, senkou_ahead_b, distance_pips, range_pips, cloud_pips,
           entry_type, score, checks_total, checks,
           direction, entry, stop_loss, take_profit, targets, targets_hit, stop_pips, break_even, break_even_stop,
           result, exit_price,
           extract(epoch from exit_at)::double precision     as exit_at,
           bars_held, result_pips, banked_pips, target_times,
           extract(epoch from break_even_at)::double precision as break_even_at
    from signals
    where strategy = any(${strategies})
      and (${symbol}::text is null or symbol = ${symbol})
    order by bar_time desc
    limit ${capped}`;
}

/**
 * Totals for the history page header, computed in the database.
 *
 * Grouped by symbol rather than summed overall, because adding a JPY pip to a
 * EUR/USD pip is adding unlike things — the same reason the backtest page
 * flags a mixed selection instead of printing one total.
 */
export async function signalStats(env = process.env, strategies = STRATEGIES) {
  const q = sql(env);
  /**
   * A RUNNING TRADE THAT HAS BANKED A TARGET COUNTS AS A WIN.
   *
   * That is not optimism, it is what the exit rule guarantees. Once a target
   * fills, `outcomeOf` records the trade as `tp<n>` whatever happens next:
   * if the remaining position is stopped out, the result is still tp1, not
   * sl. So a trade with targets_hit > 0 can no longer be recorded as a loss.
   * The only thing still undecided is how BIG the win is.
   *
   * Leaving it in the "open, outcome unknown" bucket therefore understated
   * the record: a pair could have three trades all banked and in profit and
   * read "0 of 0 reached a target".
   *
   * `won` is the count that may still grow; `tp` stays the count of
   * FINISHED winners, so the two can be told apart by anything that needs
   * to. A trade with nothing banked is still genuinely undecided and stays
   * out of both.
   *
   * net_pips adds result_pips for closed rows and banked_pips for open ones.
   * A row is one or the other, never both, so nothing is counted twice —
   * and result_pips on a closed trade already includes the pips that were
   * banked on the way, which is why the open filter is required rather than
   * merely tidy.
   */
  return q`
    select strategy, entry_type, symbol,
           count(*)                                            as total,
           count(*) filter (where result = 'open')              as open,
           count(*) filter (where result = 'open' and coalesce(targets_hit, 0) > 0) as open_winning,
           count(*) filter (where result in ('tp','tp1','tp2','tp3')) as tp,
           count(*) filter (where result in ('tp','tp1','tp2','tp3')
                               or (result = 'open' and coalesce(targets_hit, 0) > 0)) as won,
           count(*) filter (where result = 'tp3')               as tp3,
           count(*) filter (where result = 'sl')                as sl,
           count(*) filter (where result = 'be')                as be,
           count(*) filter (where result = 'expired')           as expired,
           coalesce(sum(result_pips) filter (where result in ('tp','tp1','tp2','tp3','sl','be')), 0)
             + coalesce(sum(banked_pips) filter (where result = 'open'), 0) as net_pips,
           avg(stop_pips)   filter (where result in ('tp','tp1','tp2','tp3','sl','be')) as avg_stop_pips
    from signals
    where strategy = any(${strategies})
    group by strategy, entry_type, symbol
    order by strategy, entry_type, symbol`;
}

/**
 * Bank a target on a trade that is STILL RUNNING.
 *
 * WHY THE DATABASE DECIDES WHETHER THIS IS NEWS
 * ─────────────────────────────────────────────
 * The resolver replays every open trade from its entry bar on every scan,
 * so it reports "two targets banked" on every run until the trade closes.
 * Taking that at face value would announce TP2 every fifteen minutes.
 *
 * The `coalesce(targets_hit, 0) < n` clause makes the UPDATE itself the
 * test: it matches only when this is genuinely further than the row has
 * ever been, and the row count says whether anything moved. Same discipline
 * as `recordSignals` returning the ids that actually inserted — what is new
 * is whatever the database accepted, never what the detector recomputed.
 *
 * It can only ever move forward, so a short candle window that sees fewer
 * fills than a previous run cannot walk a trade backwards.
 *
 * `result = 'open'` keeps it off closed rows: a trade that has already
 * resolved has a final targets_hit and must not be edited afterwards.
 */
export async function advanceTrade({ id, targetsHit, bankedPips = null }, env = process.env) {
  if (!Number.isFinite(targetsHit) || targetsHit <= 0) return false;
  const q = sql(env);
  const banked = Number.isFinite(bankedPips) ? bankedPips : null;
  /**
   * Two jobs, one statement, and only ONE of them is news.
   *
   * The gate used to be `targets_hit < n` alone, which was right for
   * announcing and wrong for storing: a row already sitting at the current
   * count could never be written again, so rows that reached their target
   * before banked_pips existed kept a null pip figure for ever. Backfilling
   * them has to be possible without re-announcing a target the reader was
   * told about hours ago.
   *
   * So the WHERE admits both cases — the trade went further, or its pip
   * figure is missing — and the CTE carries the PREVIOUS count out, because
   * RETURNING sees the row after the update. Advance is `previous < n`,
   * which is the only thing that gets announced; a backfill writes silently.
   *
   * Deliberately not re-written on every scan when nothing changed: the
   * replay recomputes banked_pips each run and floating point would make it
   * differ in the last digit, so `banked_pips is null` keeps that churn out
   * of the table.
   *
   * `greatest` on the SET, not a bare assignment. The backfill branch
   * admits rows whose count is ALREADY at or above this one, so assigning
   * directly would let a run holding fewer candles walk a trade backwards
   * while filling in its pips — and the next run would then re-announce a
   * target as if it were new.
   */
  const rows = await q`
    with prev as (
      select coalesce(targets_hit, 0) as hit from signals where id = ${id}
    )
    update signals s
       set targets_hit = greatest(coalesce(s.targets_hit, 0), ${targetsHit}),
           banked_pips = coalesce(${banked}, s.banked_pips),
           /*
            * Stamp the slots that are filled and not yet timed. A slot that
            * already holds a time keeps it: this statement runs on every
            * scan that backfills a pip figure, and re-stamping would drag a
            * target banked on Monday into whichever day the backfill ran,
            * moving pips between periods that have already been reported.
            *
            * now(), not the candle's time: the scanner runs minutes after
            * the bar it is reading, and the few minutes are immaterial
            * against a window that is a whole day. What matters is that the
            * value is written once and never moves.
            */
           target_times = (
             select jsonb_agg(
                      case
                        when coalesce(s.target_times -> (i - 1), 'null'::jsonb) <> 'null'::jsonb
                          then s.target_times -> (i - 1)
                        when i <= greatest(coalesce(s.targets_hit, 0), ${targetsHit})
                          then to_jsonb(extract(epoch from now())::double precision)
                        else 'null'::jsonb
                      end order by i)
               from generate_series(1, coalesce(jsonb_array_length(s.targets), 0)) as i
           )
      from prev
     where s.id = ${id}
       and s.result = 'open'
       and (prev.hit < ${targetsHit} or s.banked_pips is null)
    returning prev.hit as previous_hit`;
  if (rows.length === 0) return false;
  // News only when it actually went further than the row had ever been.
  return Number(rows[0].previous_hit) < targetsHit;
}

/**
 * One operator setting, or null when it has never been written.
 *
 * Null is the normal state and means "use the code's defaults" — see
 * db/migrations/0014 for why nothing is seeded.
 */
export async function getSetting(key, env = process.env) {
  const q = sql(env);
  const [row] = await q`select value from settings where key = ${key}`;
  return row ? row.value : null;
}

/**
 * Keep the candles a scan just used, replacing the previous copy.
 * `rows` is [{ symbol, candles: [[time, open, high, low, close], …] }].
 */
export async function savePrices(rows, timeframe, env = process.env) {
  if (rows.length === 0) return;
  const q = sql(env);
  await q`
    insert into price_snapshots (symbol, timeframe, candles, fetched_at)
    select r->>'symbol', ${timeframe}, r->'candles', now()
    from jsonb_array_elements(${JSON.stringify(rows)}::jsonb) as r
    on conflict (symbol) do update
      set timeframe = excluded.timeframe, candles = excluded.candles, fetched_at = excluded.fetched_at`;
}

/** The latest scan's candles for these pairs. `bars: 1` reads only the newest. */
export async function latestPrices(symbols, { bars = null } = {}, env = process.env) {
  if (!isConfigured(env)) return [];
  const q = sql(env);
  const rows = await q`
    select symbol, timeframe,
           case when ${bars === 1} then jsonb_build_array(candles->-1) else candles end as candles,
           (extract(epoch from fetched_at) * 1000)::float8 as fetched_at
    from price_snapshots
    where symbol in (select jsonb_array_elements_text(${JSON.stringify(symbols)}::jsonb))`;
  return rows.map((r) => ({ symbol: r.symbol, timeframe: r.timeframe, candles: r.candles, fetchedAt: Number(r.fetched_at) }));
}

/** Write one, replacing whatever was there. */
export async function putSetting(key, value, env = process.env) {
  const q = sql(env);
  await q`
    insert into settings (key, value, updated_at)
    values (${key}, ${JSON.stringify(value)}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
}

/**
 * Record that a trade's stop has moved to break-even. True only if THIS call
 * is the one that recorded it.
 *
 * The gate is the whole point. The break-even move is replayed from the
 * entry bar on every scan, so the scanner is told about it on every run from
 * the moment it happens until the trade closes; announcing from that would
 * post the same message every five minutes. `break_even_at is null` makes the
 * UPDATE itself the test for whether this is news — the same discipline as
 * recordSignals returning inserted ids and advanceTrade carrying the previous
 * count. What is new is what the database accepted, never what the replay
 * recomputed.
 *
 * Nothing reads this to decide where the stop is; the replay still does that
 * from the ticket. This answers one question: has it been recorded yet.
 */
export async function armBreakEven({ id }, env = process.env) {
  const q = sql(env);
  const rows = await q`
    update signals
       set break_even_at = now()
     where id = ${id}
       and result = 'open'
       and break_even_at is null
    returning id`;
  return rows.length > 0;
}

/**
 * Every trade that COULD have contributed to a window, for the period stats.
 *
 * Not "every trade that closed in it". A position that banked TP1 inside the
 * window and is still running belongs to it too: that third is closed and out
 * of the market, so its pips are as real as a finished trade's, and leaving
 * it out was the whole complaint. Which rows actually contributed, and how
 * much, is `buildPeriod`'s judgement — this is only the net it casts.
 *
 * The net is deliberately wider than the answer rather than narrower. A trade
 * entered after the window ended cannot have moved in it, and one that closed
 * before it began had already been credited in full, so both are excluded;
 * everything else is handed over and may well be scored at zero. Getting this
 * filter subtly wrong would silently drop pips from a total, which is the one
 * failure a reader cannot see.
 *
 * Unbounded by design — a week of signals is tens of rows, and a limit here
 * would silently truncate a total rather than fail.
 */
export async function periodRows(from, to, env = process.env, strategies = STRATEGIES) {
  const q = sql(env);
  return q`
    select id, strategy, symbol, timeframe,
           extract(epoch from bar_time)::double precision   as bar_time,
           extract(epoch from detected_at)::double precision as detected_at,
           direction, entry, stop_loss, targets, targets_hit, stop_pips,
           result, exit_price,
           extract(epoch from exit_at)::double precision     as exit_at,
           result_pips, banked_pips, target_times
    from signals
    where strategy = any(${strategies})
      and bar_time < to_timestamp(${to})
      and (exit_at is null or exit_at >= to_timestamp(${from}))
    order by bar_time asc`;
}

/**
 * How many signals this strategy has recorded since a moment.
 *
 * `since` is epoch SECONDS and comes from the caller, because "today" is the
 * reader's today: the server has no idea what midnight means to whoever is
 * looking. The dashboard sends its own local midnight rather than having
 * this guess at UTC and label a guess as "today".
 *
 * Counted in the database rather than by fetching rows and filtering them in
 * the browser — the dashboard needs the number, not the rows, and this is
 * one cheap aggregate against an indexed column.
 */
export async function countSignalsSince(since, env = process.env, strategies = STRATEGIES) {
  const q = sql(env);
  const [row] = await q`
    select count(*)::int as n
    from signals
    where strategy = any(${strategies})
      and detected_at >= to_timestamp(${since})`;
  return Number(row?.n ?? 0);
}

// ── run log ───────────────────────────────────────────────────────────────

/**
 * Open a run row and return its id.
 *
 * `source` names the trigger that asked for this scan — the value
 * authoriseScan resolved, so 'oidc' is the scheduled GitHub workflow and
 * 'token' is anything holding SCANNER_TOKEN (an external cron service, or a
 * person with curl). It is recorded because the endpoint now has two
 * triggers on purpose and "is the scanner running often enough?" cannot be
 * answered without knowing which of them is delivering. See
 * db/migrations/0009_scan_source.sql.
 *
 * A missing source is stored as NULL rather than as 'unknown': a run whose
 * trigger genuinely was not recorded must not read as a measured one.
 */
export async function startRun({ source = null } = {}, env = process.env) {
  const q = sql(env);
  const [row] = await q`
    insert into scanner_runs (source) values (${source ?? null}) returning id`;
  return row?.id ?? null;
}

/**
 * The most recent run, finished or not, or null if the scanner has never run.
 *
 * WHY THE LATEST RUN AND NOT THE LATEST *SUCCESSFUL* ONE
 * ─────────────────────────────────────────────────────
 * This feeds the staleness indicator, whose question is "did the scanner
 * run?" — a run that started and failed still answers it, and answers it
 * differently from no run at all. `ok` comes back alongside so the caller
 * can tell those two apart: a recent run with ok=false means the trigger is
 * firing and the scan is broken, which is a different repair from a trigger
 * that stopped firing. Collapsing them into one "last good scan" timestamp
 * would make a broken scanner look exactly like a dead cron.
 *
 * Unlike the signal reads this has no strategy filter, because a run is not
 * attributable to a strategy — it scans whatever the scanner is configured
 * to scan at the time.
 */
export async function lastRun(env = process.env) {
  const q = sql(env);
  const [row] = await q`
    select id, started_at, finished_at, ok, scanned, recorded, resolved, source,
           array_length(errors, 1) as error_count, errors
    from scanner_runs
    order by started_at desc
    limit 1`;
  if (!row) return null;
  return {
    id: String(row.id),
    // Seconds, like every other timestamp this API returns, so the client
    // has one unit to deal with rather than two.
    startedAt: Math.floor(new Date(row.started_at).getTime() / 1000),
    finishedAt: row.finished_at === null ? null : Math.floor(new Date(row.finished_at).getTime() / 1000),
    ok: row.ok === null ? null : Boolean(row.ok),
    scanned: Number(row.scanned ?? 0),
    recorded: Number(row.recorded ?? 0),
    resolved: Number(row.resolved ?? 0),
    source: row.source === null || row.source === undefined ? null : String(row.source),
    errorCount: Number(row.error_count ?? 0),
    /**
     * WHY the scan failed, not just how many times.
     *
     * The page could say "failed (6 errors)" and nothing else, which is a
     * number you cannot act on: it took reading the database to find that
     * every one of them was the same thing, a provider refusing with 429.
     * A failure you can count but not read is a failure you cannot fix.
     */
    errors: scrubErrors(row.errors),
  };
}

/**
 * Provider errors, made safe to show and short enough to read.
 *
 * Scrubbed because these strings reach a public page and a request URL can
 * carry an API key. Nothing in the scanner puts one in a message today -
 * Yahoo's is "Yahoo 429 for EUR/USD" - but a future error wrapping a URL
 * would, and discovering that by finding a key on the dashboard is not an
 * acceptable way to learn it.
 *
 * Deduplicated and capped: six pairs failing on one dead provider is one
 * fact repeated six times, and the first distinct reasons are what matter.
 */
export function scrubErrors(errors, limit = 3) {
  if (!Array.isArray(errors)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of errors) {
    const clean = String(raw ?? '')
      .replace(/(apikey|api_key|token|key)=[^&\s]+/gi, '$1=***')
      .slice(0, 200);
    /**
     * One dead provider reads the same for every pair, so the pair is what
     * must be ignored when grouping -- and it appears TWICE: once as the
     * prefix the scanner adds, and again inside the provider's own message
     * ("EUR/USD: Yahoo 429 for EUR/USD"). Dropping only the prefix leaves
     * six distinct strings, which is what the first version of this did.
     */
    const gist = (clean.includes(':') ? clean.slice(clean.indexOf(':') + 1) : clean)
      .replace(/\b[A-Z]{3}\/[A-Z]{3}\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (seen.has(gist)) continue;
    seen.add(gist);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

export async function finishRun(id, { ok, scanned, recorded, resolved, errors, detail }, env = process.env) {
  if (id === null) return;
  const q = sql(env);
  await q`
    update scanner_runs set
      finished_at = now(), ok = ${ok}, scanned = ${scanned},
      recorded = ${recorded}, resolved = ${resolved},
      errors = ${errors}, detail = ${JSON.stringify(detail ?? {})}::jsonb
    where id = ${id}`;
}

/**
 * Every push subscription, oldest first.
 *
 * The whole table, because a push has to reach every subscriber and there is
 * no way to narrow it: there are no topics and no users. The send path bounds
 * itself by time rather than by row count (see pushAll), so a large table
 * makes a run slower, never wrong.
 */
export async function listPushSubs(env = process.env) {
  const q = sql(env);
  return q`select endpoint, p256dh, auth from push_subs order by created_at asc`;
}

/** How many subscriptions exist. Read before accepting a new one. */
export async function countPushSubs(env = process.env) {
  const q = sql(env);
  const [row] = await q`select count(*)::int as n from push_subs`;
  return row?.n ?? 0;
}

/**
 * Remember a subscription, or refresh one already known.
 *
 * An upsert rather than an insert because a browser re-subscribes on its own
 * schedule - after a permission change, a key rotation on the push service, or
 * simply a new session - and will happily send the same endpoint again. The
 * keys are overwritten because the browser may have re-generated them, and a
 * row holding the OLD keys for a live endpoint would encrypt a payload the
 * device cannot decrypt: a notification that silently never appears.
 *
 * `failures` resets, and `last_ok` deliberately does NOT: this is somebody
 * asking to be subscribed, which is not evidence that the endpoint works.
 */
export async function savePushSub({ endpoint, p256dh, auth }, env = process.env) {
  const q = sql(env);
  await q`
    insert into push_subs (endpoint, p256dh, auth)
    values (${endpoint}, ${p256dh}, ${auth})
    on conflict (endpoint) do update
      set p256dh = excluded.p256dh,
          auth = excluded.auth,
          failures = 0`;
}

/**
 * Forget subscriptions.
 *
 * Called from two places with the same meaning: a person switching
 * notifications off, and the send path pruning an endpoint the push service
 * has reported as permanently gone. Both are "this subscription no longer
 * exists", so neither keeps a tombstone - the browser is free to subscribe
 * again tomorrow and will get a new endpoint anyway.
 */
export async function deletePushSubs(endpoints, env = process.env) {
  const list = (Array.isArray(endpoints) ? endpoints : [endpoints]).filter(Boolean);
  if (list.length === 0) return 0;
  const q = sql(env);
  const rows = await q`delete from push_subs where endpoint = any(${list}) returning endpoint`;
  return rows.length;
}

/**
 * Record what a send round did to each subscription.
 *
 * Separated from the sending so the network work and the database work do not
 * interleave: one statement per outcome at the end, rather than a write per
 * subscriber mid-flight. On a 500-row table that is the difference between two
 * queries and a thousand.
 */
export async function markPushResults({ ok = [], soft = [] }, env = process.env) {
  const q = sql(env);
  if (ok.length > 0) {
    await q`update push_subs set last_ok = now(), failures = 0 where endpoint = any(${ok})`;
  }
  if (soft.length > 0) {
    await q`update push_subs set failures = failures + 1 where endpoint = any(${soft})`;
  }
}

/**
 * Delete subscriptions that have never once worked and keep failing.
 *
 * This closes a hole in the pruner. `pushAll` deletes a row when the push
 * service answers 404 or 410, but a subscription POSTed with a made-up
 * hostname never gets an answer at all - it fails DNS, which has no status
 * code and is therefore classified 'soft' and retried for ever. Without this,
 * anybody could fill the table through the public subscribe endpoint and every
 * future send would carry the weight.
 *
 * The condition is what makes it safe: `last_ok is null` means this endpoint
 * has never accepted a single push, so a real device having a bad week is
 * untouched however many times it fails. Only something that has never worked
 * and has now failed `limit` rounds is removed.
 */
export async function prunePushJunk(limit = 10, env = process.env) {
  const q = sql(env);
  const rows = await q`
    delete from push_subs
    where last_ok is null and failures >= ${limit}
    returning endpoint`;
  return rows.length;
}

/**
 * Whether this endpoint is already subscribed.
 *
 * A primary-key lookup, used on the full-table path in pushRoute so an
 * existing subscriber refreshing its keys is never refused. Reading the whole
 * table to answer this would mean a 20,000-row scan on exactly the request
 * that is already under pressure.
 */
export async function pushSubExists(endpoint, env = process.env) {
  const q = sql(env);
  const [row] = await q`select 1 as hit from push_subs where endpoint = ${endpoint}`;
  return row !== undefined;
}
