// Applies pending migrations in supabase/migrations (Drizzle journal) to the Supabase database.
// Runs before the build on Vercel production deploys; all pending migrations go in one transaction,
// and any failure fails the build, so the new site never goes live on a half-migrated database.
// Needs DATABASE_URL (Supabase → Connect → Session pooler URI), a server-only Vercel env var: never VITE_-prefixed.
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { baselineIfNeeded, MIGRATIONS_FOLDER } from './migrate-lib.mjs';

if (process.env.VERCEL && process.env.VERCEL_ENV !== 'production') {
  console.log(`migrate: skipped on ${process.env.VERCEL_ENV} deploy (only production touches the database)`);
  process.exit(0);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.warn('migrate: DATABASE_URL is not set, so no migrations were run. See README > Automatic migrations.');
  process.exit(0);
}

const client = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 20 });
try {
  const q = (text) => client.unsafe(text);
  const marked = await baselineIfNeeded(q);
  if (marked.length) console.log(`migrate: existing database detected, marked as applied: ${marked.join(', ')}`);
  const before = (await q('select count(*)::int as n from drizzle.__drizzle_migrations'))[0].n;
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
  const after = (await q('select count(*)::int as n from drizzle.__drizzle_migrations'))[0].n;
  console.log(after > before ? `migrate: applied ${after - before} migration(s)` : 'migrate: database is up to date');
} catch (e) {
  // Never print the connection string; the message from Postgres is enough to act on.
  console.error('migrate: FAILED, nothing was changed (rolled back):', e.cause?.message ?? e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
