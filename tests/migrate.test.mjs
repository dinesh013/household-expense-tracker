// Automatic migrations: runs the real Drizzle migrator + baseline (scripts/migrate-lib.mjs) on PGlite.
// Usage: node tests/migrate.test.mjs   (part of npm run test:sql)
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baselineIfNeeded, INITIAL, MIGRATIONS_FOLDER, readJournal } from '../scripts/migrate-lib.mjs';

let passed = 0;
let failed = 0;
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ok   ', name); } catch (e) { failed++; console.log('  FAIL ', name, '\n        ', e.message); }
}

const stub = readFileSync(new URL('./supabase_stub.sql', import.meta.url), 'utf8');
const sqlFiles = readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql')).sort();
const tags = sqlFiles.map((f) => f.replace(/\.sql$/, ''));
// What production had before automatic migrations: the INITIAL ones run by hand, nothing later.
const handRun = tags.slice(0, INITIAL.length);

/**
 * In production Drizzle runs each migration through postgres.js, which sends a query without parameters as a
 * simple query, so a file with many statements runs as one. PGlite's query() takes one statement, so
 * parameterless queries go through exec() here to behave the same.
 */
function simpleProtocol(target) {
  return new Proxy(target, {
    get(t, k) {
      if (k === 'query') {
        return async (q, params, opts) => ((!params || params.length === 0) && opts?.rowMode !== 'array'
          ? (await t.exec(q)).at(-1) ?? { rows: [], fields: [], affectedRows: 0 }
          : t.query(q, params, opts));
      }
      if (k === 'transaction') return (fn) => t.transaction((tx) => fn(simpleProtocol(tx)));
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

/** A database with the Supabase auth stub and, optionally, some migrations run by hand (as in the SQL Editor). */
async function database(handRun = []) {
  const pg = new PGlite();
  await pg.exec(stub);
  for (const tag of handRun) await pg.exec(readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8'));
  return pg;
}
const q = (pg) => async (text) => (await pg.query(text)).rows;
const applied = async (pg) => (await pg.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n;
/** What scripts/migrate.mjs does: baseline, then the Drizzle migrator. Returns the tags marked by the baseline. */
async function migrateAll(pg, folder = MIGRATIONS_FOLDER) {
  const marked = await baselineIfNeeded(q(pg));
  await migrate(drizzle(simpleProtocol(pg)), { migrationsFolder: folder });
  return marked;
}
const exists = async (pg, rel) => (await pg.query(`select to_regclass('${rel}') is not null as ok`)).rows[0].ok;

/** A copy of the migrations folder with an extra migration appended to the journal. */
function folderWith(name, sql) {
  const dir = mkdtempSync(join(tmpdir(), 'het-mig-'));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = readJournal();
  const last = journal.entries.at(-1);
  const tag = `29991231000001_${name}`;
  journal.entries.push({ idx: journal.entries.length, version: '7', when: last.when + 60000, tag, breakpoints: true });
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(journal));
  writeFileSync(join(dir, `${tag}.sql`), sql);
  return dir;
}

console.log('Automatic migrations (Drizzle)');

await check('every migration file is in the journal, in order, and the first ten are baselined', async () => {
  const j = readJournal();
  eq(j.entries.map((e) => e.tag), tags, 'journal matches the files');
  assert(j.entries.every((e, i) => i === 0 || e.when > j.entries[i - 1].when), 'journal times increase');
  eq(INITIAL.map((i) => i.tag), tags.slice(0, INITIAL.length), 'baseline list is the oldest migrations');
});

await check('fresh database: every migration is applied, a second run changes nothing', async () => {
  const pg = await database();
  eq(await migrateAll(pg), [], 'nothing to baseline');
  eq(await applied(pg), tags.length, 'all recorded');
  assert(await exists(pg, 'public.receipt_scans'), 'latest tables exist');
  await migrateAll(pg);
  eq(await applied(pg), tags.length, 'unchanged');
});

await check('live-style database (0001–0010 run by hand): those marked as applied, only later ones run', async () => {
  const pg = await database(handRun);
  await pg.exec("insert into auth.users (id, email) values ('11111111-1111-1111-1111-111111111111', 'a@example.com')");
  eq(await migrateAll(pg), handRun, 'hand-run ones baselined');
  eq(await applied(pg), tags.length, 'recorded once');
  assert(await exists(pg, 'public.receipt_scans'), 'later migrations applied');
  eq((await pg.query('select count(*)::int as n from public.profiles')).rows[0].n, 1, 'data untouched');
});

await check('database with 0001–0009 run by hand gets 0010 and everything after applied', async () => {
  const pg = await database(tags.slice(0, 9));
  eq(await migrateAll(pg), tags.slice(0, 9), 'first nine baselined');
  eq(await applied(pg), tags.length, 'the rest applied');
  assert(await exists(pg, 'public.interim_payments'), 'interim_payments created');
});

await check('a new migration is applied on the next run', async () => {
  const pg = await database(handRun);
  await migrateAll(pg);
  const dir = folderWith('add_widgets', 'create table public.widgets (id int primary key);\ncomment on table public.widgets is $$test$$;');
  await migrateAll(pg, dir);
  eq(await applied(pg), tags.length + 1, 'one more recorded');
  assert(await exists(pg, 'public.widgets'), 'widgets created');
});

await check('a failing migration changes nothing (one transaction)', async () => {
  const pg = await database(handRun);
  await migrateAll(pg);
  const dir = folderWith('broken', 'create table public.half_done (id int);\nselect * from no_such_table;');
  let threw = false;
  try { await migrateAll(pg, dir); } catch { threw = true; }
  assert(threw, 'the run fails');
  assert(!(await exists(pg, 'public.half_done')), 'first statement rolled back');
  eq(await applied(pg), tags.length, 'nothing recorded');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
