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
// Where we are connecting, as postgres.js read it (host, port and user are not secrets; the password is never logged).
const host = client.options.host.join(',');
const port = client.options.port.join(',');
const user = client.options.user;
console.log(`migrate: connecting to ${host}:${port} as ${user}`);
for (const hint of connectionHints(host, port, user)) console.warn(`migrate: check DATABASE_URL: ${hint}`);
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

/** Plain-English warnings for the usual DATABASE_URL mistakes, printed before connecting. */
function connectionHints(host, port, user) {
  const out = [];
  if (/^db\.[a-z0-9]+\.supabase\.co$/i.test(host)) {
    out.push('this is the Direct connection, which is IPv6-only and unreachable from Vercel. Use Supabase → Connect → Session pooler.');
  } else if (!/\.pooler\.supabase\.com$/i.test(host)) {
    out.push(`the host "${host}" is not a Supabase pooler address (it should look like aws-0-<region>.pooler.supabase.com). Copy the Session pooler string again.`);
  }
  if (/\.pooler\.supabase\.com$/i.test(host) && !/^postgres\.[a-z0-9]+$/i.test(user)) {
    out.push(`the pooler user must be postgres.<project-ref>, not "${user}".`);
  }
  if (port === '6543') out.push('port 6543 is the Transaction pooler; use the Session pooler (port 5432).');
  return out;
}
