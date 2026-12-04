// Usage: npm run migration:new -- add_something
// Creates supabase/migrations/<timestamp>_<name>.sql and registers it in the Drizzle journal.
// Push it to main and the production Vercel build applies it (scripts/migrate.mjs). No SQL Editor needed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATIONS_FOLDER, readJournal } from './migrate-lib.mjs';

const name = (process.argv[2] ?? '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_|_$/g, '');
if (!name) { console.error('Give the migration a name, e.g. npm run migration:new -- add_goals'); process.exit(1); }
const journalPath = join(MIGRATIONS_FOLDER, 'meta', '_journal.json');
const journal = readJournal();
const now = new Date();
const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
const tag = `${stamp}_${name}`;
const when = Math.max(now.getTime(), ...journal.entries.map((e) => e.when + 1));
const file = join(MIGRATIONS_FOLDER, `${tag}.sql`);
if (existsSync(file)) { console.error(`${file} already exists`); process.exit(1); }
writeFileSync(file, `-- ${name}\n-- Never edit this file once it has been deployed; add a new migration instead.\n`);
journal.entries.push({ idx: journal.entries.length, version: '7', when, tag, breakpoints: true });
writeFileSync(journalPath, JSON.stringify(journal, null, 2) + '\n');
console.log(`Created ${file}`);
