/** The one-off database move, run between two real databases. */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { comparable, copyDatabase } from '../scripts/copy-database.mjs';
import { connect, databaseUrl, migrate, poolOptions, resetClient } from './db.mjs';

const BASE = process.env.TEST_DATABASE_URL;
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
const at = (name) => Object.assign(new URL(BASE), { pathname: `/${name}` }).toString();

describe('choosing a database', () => {
  it('prefers SUPABASE_DATABASE_URL and falls back when it is absent or blank', () => {
    expect(databaseUrl({ DATABASE_URL: 'a', SUPABASE_DATABASE_URL: 'b' })).toBe('b');
    expect(databaseUrl({ DATABASE_URL: 'a', SUPABASE_DATABASE_URL: ' ' })).toBe('a');
    expect(databaseUrl({})).toBe('');
  });

  it('encrypts every remote connection, whatever the URL says', () => {
    const o = poolOptions('postgresql://u:p%40ss@x.pooler.supabase.com:6543/postgres?sslmode=disable');
    expect(o.ssl).toBeTruthy();
    expect(o.connectionString).not.toContain('sslmode');
    expect(o.connectionString).toContain('p%40ss');
    expect(poolOptions('postgresql://u@127.0.0.1:5432/x').ssl).toBe(false);
  });
});

describe.skipIf(!BASE)('copying a database', () => {
  let admin;
  const names = ['copytest_src', 'copytest_dst'];
  const [from, to] = BASE ? names.map(at) : [];
  const reset = async () => {
    for (const n of names) {
      await admin.query(`drop database if exists ${n} with (force)`);
      await admin.query(`create database ${n}`);
    }
    // Supabase's shipped setting: floats are stored whole and PRINTED to 15
    // digits, so a comparison of printed values fails on identical rows.
    await admin.query('alter database copytest_dst set extra_float_digits = 0');
  };
  beforeAll(() => {
    admin = new pg.Pool({ connectionString: BASE });
  });
  beforeEach(async () => {
    await reset();
    await migrate(files, { DATABASE_URL: from });
    resetClient();
    const q = connect(from);
    await q.query(`insert into signals (id, strategy, symbol, timeframe, bar_time, detected_at, source, distance_pips, result)
      select 'x' || g, 'ichimoku', 'EUR/USD', '30M', to_timestamp(g), now(), 'candle', 0.1::float8 + 0.2::float8 * g, 'open'
      from generate_series(1, 450) g`);
    await q.query(`update signals set checks = '[{"label":"čeku ☁ \\"q\\"","pass":null}]', targets = '[1.10151,1.2,0.1]' where id = 'x7'`);
    await q.query(`insert into scanner_runs (id, started_at, errors) overriding system value
      values (9007199254740993, '2026-12-01T00:00:00.123456Z', '{"a,b","c"}'), (41, now(), '{}')`);
    await q.query(`insert into settings (key, value) values ('freezes', '[{"start":1,"note":"NFP"}]')`);
  });
  afterAll(async () => {
    for (const n of names) await admin.query(`drop database if exists ${n} with (force)`);
    await admin.end();
  });

  it('moves every row unchanged, then refuses to run again', async () => {
    const out = await copyDatabase({ from, to, files, log: () => {} });
    expect(out.counts).toMatchObject({ signals: 450, scanner_runs: 2, settings: 1, push_subs: 0 });
    const q = connect(to);
    const [r] = await q.query(`select started_at::text as t, errors from scanner_runs where id = 9007199254740993`);
    expect(r.t).toContain('.123456');
    expect(r.errors).toEqual(['a,b', 'c']);
    // The next run gets a fresh id rather than colliding with a copied one.
    await q.query('insert into scanner_runs default values');

    await q.query(`update signals set result = 'sl' where id = 'x1'`);
    expect((await copyDatabase({ from, to, files, log: () => {} })).copied).toBe(false);
    expect((await q.query(`select result from signals where id = 'x1'`))[0].result).toBe('sl');
  });

  it('compares what is stored, so a float changed in its last digit is caught', async () => {
    const [a, b] = await Promise.all(
      [`0.1::float8 + 0.2::float8`, `0.3::float8`].map((v) =>
        connect(to).query(`select ${v} as printed, float8send(${v})::text as stored`),
      ),
    );
    expect(a[0].printed).toBe(b[0].printed);
    expect(a[0].stored).not.toBe(b[0].stored);
    expect(comparable('x', 'double precision')).toContain('float8send');
  });

  it('can be run again after dying part way', async () => {
    await migrate(files, { DATABASE_URL: to });
    resetClient();
    await connect(to).query(`insert into settings (key, value) values ('half', '1')`);
    await copyDatabase({ from, to, files, log: () => {} });
    expect(await connect(to).query('select key from settings')).toEqual([{ key: 'freezes' }]);
  });

  it('stops before writing when the source has something the target cannot hold', async () => {
    await connect(from).query('alter table signals add column surprise text');
    await expect(copyDatabase({ from, to, files, log: () => {} })).rejects.toThrow(/surprise/);
    expect((await connect(to).query('select count(*)::int as n from settings'))[0].n).toBe(0);
  });

  it('leaves no table readable without row level security', async () => {
    const open = await connect(from).query(
      `select tablename from pg_tables where schemaname = 'public' and not rowsecurity`,
    );
    expect(open).toEqual([]);
  });
});
