// Shared by scripts/migrate.mjs (production) and tests/migrate.test.mjs (PGlite).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations');

// Migrations written before automatic migrations existed (run by hand in the Supabase SQL Editor), each with
// an object it creates. On a database set up by hand these are marked as applied instead of re-run.
// Checked in order; the first one missing stops the marking, and the migrator applies it and everything after.
// Never add later migrations here: from 0011 on they are only ever applied by the migrator.
export const INITIAL = [
  { tag: '20261118000001_schema', marker: "select to_regclass('public.expenses') is not null as ok" },
  { tag: '20261118000002_helpers_triggers', marker: "select to_regprocedure('public.expenses_guard()') is not null as ok" },
  { tag: '20261118000003_settlement_rpc', marker: "select to_regprocedure('public.get_month_summary(uuid,integer,integer)') is not null as ok" },
  { tag: '20261118000004_rls', marker: "select exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'expenses' and policyname = 'expenses_select') as ok" },
  { tag: '20261119000005_category_order_delete', marker: "select to_regprocedure('public.reorder_categories(uuid,uuid[])') is not null as ok" },
  { tag: '20261119000006_activity_log', marker: "select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'expense_history' and column_name = 'seq') as ok" },
  { tag: '20261120000007_change_requests', marker: "select to_regclass('public.change_requests') is not null as ok" },
  { tag: '20261120000008_ai_insights', marker: "select to_regclass('public.ai_insights') is not null as ok" },
  { tag: '20261130000009_split_start_budgets', marker: "select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'households' and column_name = 'start_month') as ok" },
  { tag: '20261203000010_interim_payments', marker: "select to_regclass('public.interim_payments') is not null as ok" },
];

export const readJournal = () => JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'));

/**
 * First run against a database that was set up by hand: record the hand-run migrations as applied.
 * q(sql) must run one statement and return its rows. Returns the tags it marked.
 */
export async function baselineIfNeeded(q) {
  await q('create schema if not exists drizzle');
  await q('create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)');
  const [{ n }] = await q('select count(*)::int as n from drizzle.__drizzle_migrations');
  if (n > 0) return [];
  const journal = readJournal();
  const marked = [];
  for (const { tag, marker } of INITIAL) {
    const [{ ok }] = await q(marker);
    if (!ok) break;
    const entry = journal.entries.find((e) => e.tag === tag);
    if (!entry) throw new Error(`${tag} is missing from the journal`);
    // Same hash Drizzle records when it applies a file itself.
    const hash = createHash('sha256').update(readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`)).toString()).digest('hex');
    await q(`insert into drizzle.__drizzle_migrations (hash, created_at) values ('${hash}', ${Number(entry.when)})`);
    marked.push(tag);
  }
  return marked;
}
