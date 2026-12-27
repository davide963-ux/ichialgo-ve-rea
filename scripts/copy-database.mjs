/**
 * Copy every table from DATABASE_URL to SUPABASE_DATABASE_URL, once.
 *
 *   node scripts/copy-database.mjs
 *
 * Reads the source and never writes to it. Refuses a target that already
 * holds signals, so running it twice cannot put old rows back over new ones.
 *
 * Rows travel as JSON text that Postgres writes and Postgres reads. Passing
 * them through JavaScript values would round a bigint and cut a timestamp
 * from microseconds to milliseconds.
 */
import 'dotenv/config';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect, migrate, resetClient } from '../server/db.mjs';

const BATCH = 200;
const id = (name) => `"${String(name).replaceAll('"', '""')}"`;

const tablesOf = async (q) =>
  (await q.query(`select tablename from pg_tables where schemaname = 'public' order by 1`)).map((r) => r.tablename);
const columnsOf = async (q, table) =>
  (
    await q.query(
      `select column_name, data_type from information_schema.columns
       where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position`,
      [table],
    )
  ).map((r) => ({ name: r.column_name, type: r.data_type }));

/**
 * A column in a form that is equal only when the STORED value is equal.
 *
 * Supabase ships with extra_float_digits = 0, which prints a float to 15
 * digits however many it holds, so identical rows on the two servers render
 * as different text. The bytes do not depend on a display setting.
 */
export const comparable = (name, type) =>
  type === 'double precision' || type === 'real' ? `float8send(${id(name)}::float8)::text as ${id(name)}` : id(name);

/** Row count plus an order-independent hash of the contents. */
async function fingerprint(q, table, cols) {
  const list = cols.map((c) => comparable(c.name, c.type)).join(', ');
  // A server set to another time zone would render timestamps differently and
  // fail this check. That is the safe direction to be wrong in.
  const [r] = await q.query(
    `select count(*)::text as n, coalesce(md5(string_agg(h, '' order by h)), '') as h
     from (select md5((select jsonb_object_agg(key, value) from jsonb_each(to_jsonb(t)))::text) as h
           from (select ${list} from public.${id(table)}) t) x`,
  );
  return `${r.n}:${r.h}`;
}

export async function copyDatabase({ from, to, files, log = console.log }) {
  if (!from || !to) throw new Error('Both DATABASE_URL and SUPABASE_DATABASE_URL are needed.');
  if (new URL(from).host === new URL(to).host && new URL(from).pathname === new URL(to).pathname) {
    throw new Error('Source and target are the same database.');
  }
  const src = connect(from);
  const dst = connect(to);

  await migrate(files, { DATABASE_URL: to });
  resetClient();
  const [{ n }] = await dst.query('select count(*)::text as n from public.signals');
  if (n !== '0') {
    log(`copy: target already holds ${n} signals - nothing copied.`);
    return { copied: false };
  }

  const tables = (await tablesOf(src)).filter((t) => t !== 'schema_migrations');
  const known = new Set(await tablesOf(dst));
  const missing = tables.filter((t) => !known.has(t));
  if (missing.length > 0) throw new Error(`Tables the migrations do not create: ${missing.join(', ')}`);

  // Every column is checked before anything is written.
  const plan = [];
  for (const table of tables) {
    const cols = await columnsOf(src, table);
    const have = new Set((await columnsOf(dst, table)).map((c) => c.name));
    const lost = cols.map((c) => c.name).filter((c) => !have.has(c));
    if (lost.length > 0) throw new Error(`${table}: target is missing ${lost.join(', ')}`);
    plan.push({ table, cols });
  }
  // signals last: it is what marks the target as already filled, so a copy
  // that dies part way can be run again.
  plan.sort((a, b) => (a.table === 'signals') - (b.table === 'signals') || a.table.localeCompare(b.table));

  const counts = {};
  for (const { table, cols } of plan) {
    const list = cols.map((c) => id(c.name)).join(', ');
    const t = `public.${id(table)}`;
    // Rows an interrupted attempt left behind. signals is known to be empty.
    if (table !== 'signals') await dst.query(`delete from ${t}`);
    const [{ body }] = await src.query(
      `select coalesce(json_agg(b), '[]')::text as body from (
         select json_agg(x)::text as b from (
           select row_to_json(r) as x, (row_number() over () - 1) / ${BATCH} as g
           from (select ${list} from ${t}) r) s group by g) q`,
    );
    const batches = JSON.parse(body); // an array of JSON TEXTS; the rows are not parsed here
    const insert = (rows) =>
      dst.query(
        `insert into ${t} (${list}) overriding system value
         select ${list} from json_populate_recordset(null::${t}, $1::json)`,
        [rows],
      );
    if (table === 'signals' && batches.length > 0) {
      await insert(`[${batches.map((b) => b.slice(1, -1)).join(',')}]`); // one statement: all or nothing
    } else {
      for (const rows of batches) await insert(rows);
    }
    const [a, b] = [await fingerprint(src, table, cols), await fingerprint(dst, table, cols)];
    if (a !== b) throw new Error(`${table}: copy does not match the source (${a} vs ${b})`);
    counts[table] = Number(a.split(':')[0]);
    log(`copy: ${table} ${counts[table]} rows, contents match`);
  }

  // Identity counters restart at 1 on a new database.
  await dst.query(
    `select setval(pg_get_serial_sequence('public.scanner_runs', 'id'), coalesce(max(id), 0) + 1, false)
     from public.scanner_runs`,
  );
  return { copied: true, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, text: readFileSync(path.join(dir, name), 'utf8') }));
  if (!process.env.SUPABASE_DATABASE_URL?.trim()) {
    console.log('copy: SUPABASE_DATABASE_URL is not set - skipping.');
  } else {
    await copyDatabase({ from: process.env.DATABASE_URL?.trim(), to: process.env.SUPABASE_DATABASE_URL.trim(), files });
  }
}
