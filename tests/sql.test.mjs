// Runs the real migrations on an in-process Postgres (PGlite) with a Supabase auth stub,
// then exercises RLS, validation, settlement maths and month close/reopen.
// Usage: npm run test:sql
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
let passed = 0;
let failed = 0;

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const canon = (v) => JSON.stringify(v, (_, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x);
const eq = (a, b, msg) => assert(canon(a) === canon(b), `${msg}: expected ${canon(b)}, got ${canon(a)}`);

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ', name);
  } catch (e) {
    failed++;
    console.log('  FAIL ', name, '\n        ', e.message);
  } finally {
    await db.exec('reset role');
  }
}

async function as(user) {
  await db.exec('reset role');
  await db.query(
    "select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.email', $2, false)",
    [user?.id ?? '', user?.email ?? ''],
  );
  await db.exec(user ? 'set role authenticated' : 'set role anon');
}

async function service() {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.email', '', false)");
}

async function expectError(fn, pattern) {
  try {
    await fn();
  } catch (e) {
    assert(pattern.test(e.message), `unexpected error: ${e.message}`);
    return;
  }
  throw new Error(`expected an error matching ${pattern}`);
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const rpc = async (fn, ...args) => {
  const ph = args.map((_, i) => `$${i + 1}`).join(', ');
  return (await db.query(`select public.${fn}(${ph}) as r`, args)).rows[0].r;
};

// Dates in IST
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const [ty, tm] = today.split('-').map(Number);
const prevY = tm === 1 ? ty - 1 : ty;
const prevM = tm === 1 ? 12 : tm - 1;
const prevDate = `${prevY}-${String(prevM).padStart(2, '0')}-15`;
const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);

const arun = { id: '11111111-1111-1111-1111-111111111111', email: 'arun@example.com', name: 'Arun' };
const priya = { id: '22222222-2222-2222-2222-222222222222', email: 'priya@example.com', name: 'Priya' };
const vik = { id: '33333333-3333-3333-3333-333333333333', email: 'vik@example.com', name: 'Vik' };
const outsider = { id: '44444444-4444-4444-4444-444444444444', email: 'out@example.com', name: 'Out' };

console.log('Loading migrations…');
await db.exec(readFileSync(join(root, 'tests/supabase_stub.sql'), 'utf8'));
const migDir = join(root, 'supabase/migrations');
for (const f of readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()) {
  await db.exec(readFileSync(join(migDir, f), 'utf8'));
}
for (const u of [arun, priya, vik, outsider]) {
  await db.query('insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)', [
    u.id, u.email, { display_name: u.name },
  ]);
}

let hid;
let catId;
const insertExpense = (amount, description, paidBy, date = today, extra = {}) =>
  db.query(
    `insert into public.expenses (household_id, amount, description, category_id, expense_date, paid_by, note)
     values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [hid, amount, description, extra.category ?? catId, date, paidBy, extra.note ?? null],
  );

console.log('\nHousehold & access');
await check('signup creates a profile from metadata', async () => {
  const p = await one('select display_name, email from public.profiles where id = $1', [arun.id]);
  eq(p, { display_name: 'Arun', email: 'arun@example.com' }, 'profile');
});
await check('owner creates household with 9 default categories', async () => {
  await as(arun);
  hid = await rpc('create_household', 'Home');
  const c = await one('select count(*)::int as n, min(id::text) as any from public.categories where household_id = $1', [hid]);
  eq(c.n, 9, 'category count');
  catId = (await one("select id from public.categories where household_id = $1 and name = 'Groceries'", [hid])).id;
  eq(await rpc('household_role', hid), 'owner', 'role');
  eq((await one('select start_month::text as m from public.households where id = $1', [hid])).m, `${today.slice(0, 8)}01`, 'starts this month');
  // These tests backdate expenses by months, so start the household a year ago.
  await service();
  await db.query("update public.households set start_month = (date_trunc('month', now()) - interval '12 months')::date where id = $1", [hid]);
});
await check('cannot create a second household', async () => {
  await as(arun);
  await expectError(() => rpc('create_household', 'Second'), /already belong/);
});
let priyaToken;
let vikToken;
await check('owner creates invite links; bad role rejected', async () => {
  await as(arun);
  priyaToken = await rpc('create_invite', hid, 'member', ' Priya ');
  vikToken = await rpc('create_invite', hid, 'viewer', null);
  assert(/^[0-9a-f]{64}$/.test(priyaToken), `token shape ${priyaToken}`);
  assert(priyaToken !== vikToken, 'tokens differ');
  eq((await one('select label from public.household_invites where token = $1', [priyaToken])).label, 'Priya', 'label trimmed');
  await expectError(() => rpc('create_invite', hid, 'owner', null), /Member or Viewer/);
});
await check('link holder sees the invite and joins with it', async () => {
  await as(priya);
  const info = (await db.query('select * from public.get_invite($1)', [priyaToken])).rows[0];
  eq(info, { household_name: 'Home', role: 'member', invited_by_name: 'Arun', state: 'valid' }, 'invite info');
  eq((await db.query('select * from public.get_invite($1)', ['nope'])).rows.length, 0, 'unknown token');
  await rpc('accept_invite', priyaToken);
  eq(await rpc('household_role', hid), 'member', 'priya role');
  await as(vik);
  await rpc('accept_invite', vikToken);
  eq(await rpc('household_role', hid), 'viewer', 'vik role');
});
await check('invite links are single use, expire and can be cancelled', async () => {
  await as(outsider);
  eq((await db.query('select state from public.get_invite($1)', [priyaToken])).rows[0].state, 'accepted', 'used state');
  await expectError(() => rpc('accept_invite', priyaToken), /already been used/);
  await expectError(() => rpc('accept_invite', 'not-a-token'), /not valid/);
  await as(arun);
  const t1 = await rpc('create_invite', hid, 'member', null);
  const t2 = await rpc('create_invite', hid, 'member', null);
  const id1 = (await one('select id from public.household_invites where token = $1', [t1])).id;
  await rpc('cancel_invite', id1);
  await service();
  await db.query("update public.household_invites set expires_at = now() - interval '1 minute' where token = $1", [t2]);
  await as(outsider);
  await expectError(() => rpc('accept_invite', t1), /not valid/);
  eq((await db.query('select state from public.get_invite($1)', [t2])).rows[0].state, 'expired', 'expired state');
  await expectError(() => rpc('accept_invite', t2), /expired/);
  eq((await one('select count(*)::int as n from public.households')).n, 0, 'outsider still outside');
});
await check('someone already in a household cannot join another', async () => {
  await as(arun);
  const t = await rpc('create_invite', hid, 'member', null);
  await as(priya);
  await expectError(() => rpc('accept_invite', t), /already belong/);
  await as(arun);
  await rpc('cancel_invite', (await one('select id from public.household_invites where token = $1', [t])).id);
});
await check('only the owner creates or cancels invite links', async () => {
  await as(priya);
  await expectError(() => rpc('create_invite', hid, 'member', null), /Only the Owner/);
  eq((await one('select count(*)::int as n from public.household_invites')).n, 0, 'member cannot read invites/tokens');
  await as(null);
  await expectError(() => db.query("select * from public.get_invite('x')"), /permission denied/);
});
await check('outsider sees nothing and cannot write', async () => {
  await as(outsider);
  eq((await one('select count(*)::int as n from public.households')).n, 0, 'households');
  eq((await one('select count(*)::int as n from public.household_members')).n, 0, 'members');
  await expectError(() => rpc('get_month_summary', hid, ty, tm), /not a member/);
  await expectError(() => insertExpense(10, 'Hack', outsider.id), /row-level security|permission to add/);
});
await check('anon role has no table access', async () => {
  await as(null);
  await expectError(() => db.query('select * from public.expenses'), /permission denied/);
});
await check('profiles visible only to co-members', async () => {
  await as(arun);
  eq((await one('select count(*)::int as n from public.profiles')).n, 3, 'arun sees household profiles');
  await as(outsider);
  eq((await one('select count(*)::int as n from public.profiles')).n, 1, 'outsider sees only self');
});

console.log('\nExpenses & validation');
await check('members log expenses; logged_by is set server-side', async () => {
  await as(arun);
  await insertExpense('1000.00', 'Rent share', arun.id);
  await as(priya);
  await insertExpense('333.33', 'Vegetables', priya.id);
  const r = (await insertExpense('0.01', 'Tip (for Arun)', arun.id)).rows[0];
  eq(r.logged_by, priya.id, 'logged_by');
  eq(r.paid_by, arun.id, 'paid_by');
});
await check('client cannot set logged_by directly', async () => {
  await as(priya);
  await expectError(
    () => db.query(
      'insert into public.expenses (household_id, amount, description, category_id, paid_by, logged_by) values ($1, 5, $2, $3, $4, $4)',
      [hid, 'Spoof', catId, arun.id]),
    /permission denied/);
});
await check('invalid inputs are rejected by the database', async () => {
  await as(priya);
  await expectError(() => insertExpense('0', 'Zero', priya.id), /check constraint|violates/);
  await expectError(() => insertExpense('-5', 'Negative', priya.id), /check constraint|violates/);
  await expectError(() => insertExpense('10', '   ', priya.id), /Description is required|check constraint/);
  await expectError(() => insertExpense('10', 'Future', priya.id, tomorrow), /future/);
  await expectError(() => insertExpense('10', 'Viewer paid', vik.id), /Owner or Member/);
});
await check('viewer can read but not write', async () => {
  await as(vik);
  eq((await one('select count(*)::int as n from public.expenses')).n, 3, 'viewer reads');
  await expectError(() => insertExpense('10', 'Viewer add', priya.id), /row-level security|permission to add/);
  await db.query('delete from public.expenses');
  eq((await one('select count(*)::int as n from public.expenses')).n, 3, 'delete silently filtered');
});
await check('interim settlement: equal split, exact paise, one payment', async () => {
  await as(vik);
  const s = await rpc('get_month_summary', hid, ty, tm);
  eq(s.status, 'open', 'status');
  eq(s.is_current, true, 'is_current');
  eq(s.total_paise, 133334, 'total');
  eq(s.participant_count, 2, 'viewers excluded');
  const byId = Object.fromEntries(s.people.map((p) => [p.user_id, p]));
  eq([byId[arun.id].paid_paise, byId[arun.id].share_paise, byId[arun.id].balance_paise], [100001, 66667, 33334], 'arun');
  eq([byId[priya.id].paid_paise, byId[priya.id].share_paise, byId[priya.id].balance_paise], [33333, 66667, -33334], 'priya');
  eq(s.transfers, [{ from: priya.id, to: arun.id, amount_paise: 33334 }], 'transfers');
});
await check('odd paisa goes to one person and balances sum to zero', async () => {
  await as(arun);
  await insertExpense('0.01', 'Odd paisa', arun.id);
  const s = await rpc('get_month_summary', hid, ty, tm);
  eq(s.total_paise, 133335, 'total');
  eq(s.people.map((p) => p.share_paise).sort(), [66667, 66668], 'shares');
  eq(s.people.reduce((a, p) => a + p.balance_paise, 0), 0, 'balance sum');
  eq(s.people.reduce((a, p) => a + p.share_paise, 0), 133335, 'share sum');
});
await check('edits are recorded in history; household and logged_by immutable', async () => {
  await as(arun); // only the Owner edits (since 0007)
  const e = (await db.query("update public.expenses set amount = 1200, note = 'revised' where description = 'Rent share' returning *")).rows[0];
  eq(e.logged_by, arun.id, 'logged_by kept');
  const h = (await db.query("select action, changed_by, changes from public.expense_history where expense_id = $1 order by changed_at", [e.id])).rows;
  eq(h.map((x) => x.action), ['created', 'updated'], 'history actions');
  eq(h[1].changed_by, arun.id, 'changed_by');
  eq(h[1].changes.amount, { from: 1000, to: 1200 }, 'amount diff');
  eq(h[1].changes.note, { from: null, to: 'revised' }, 'note diff');
  await db.query("update public.expenses set amount = 1000, note = null where id = $1", [e.id]);
});

console.log('\nMonth close, payments, reopen');
await check('backdated expenses before anyone joined split among founding members', async () => {
  await as(priya);
  await insertExpense('500.00', 'Last month gas', priya.id, prevDate);
  const s = await rpc('get_month_summary', hid, prevY, prevM);
  eq(s.is_past, true, 'is_past');
  eq(s.participant_count, 2, 'participants');
  eq(s.transfers, [{ from: arun.id, to: priya.id, amount_paise: 25000 }], 'transfers');
});
await check('clients cannot call internal settlement functions', async () => {
  await as(arun);
  await expectError(() => rpc('compute_settlement', hid, ty, tm), /permission denied/);
  await expectError(() => rpc('close_month_internal', hid, prevY, prevM, arun.id), /permission denied/);
});
await check('only the owner closes, and only months that have ended', async () => {
  await as(priya);
  await expectError(() => rpc('close_month', hid, prevY, prevM), /Only the Owner/);
  await as(arun);
  await expectError(() => rpc('close_month', hid, ty, tm), /once it has ended/);
  eq((await rpc('get_month_summary', hid, prevY, prevM)).status, 'open', 'not closed automatically');
  await rpc('close_month', hid, prevY, prevM);
  await expectError(() => rpc('close_month', hid, prevY, prevM), /already closed/);
  const c = await one('select status, closed_by from public.month_closures where household_id = $1 and year = $2 and month = $3', [hid, prevY, prevM]);
  eq(c, { status: 'closed', closed_by: arun.id }, 'closure');
});
await check('closed month locks its expenses', async () => {
  await as(arun);
  await expectError(() => db.query("update public.expenses set amount = 600 where description = 'Last month gas'"), /closed/);
  await expectError(() => db.query("delete from public.expenses where description = 'Last month gas'"), /closed/);
  await expectError(() => db.query("update public.expenses set expense_date = $1 where description = 'Vegetables'", [prevDate]), /closed/);
  await as(priya);
  await expectError(() => insertExpense('10', 'Late entry', priya.id, prevDate), /closed/);
});
await check('closed month shows final settlement with payment rows', async () => {
  await as(vik);
  const s = await rpc('get_month_summary', hid, prevY, prevM);
  eq(s.status, 'closed', 'status');
  eq(s.payments.length, 1, 'payments');
  eq([s.payments[0].from, s.payments[0].to, s.payments[0].amount_paise, s.payments[0].paid_on], [arun.id, priya.id, 25000, null], 'payment');
});
await check('mark paid: payer/receiver/owner only, sensible date', async () => {
  await as(vik);
  const pid = (await rpc('get_month_summary', hid, prevY, prevM)).payments[0].id;
  await expectError(() => rpc('mark_payment', pid, today), /payer, the receiver or the Owner/);
  await as(priya);
  await expectError(() => rpc('mark_payment', pid, tomorrow), /between/);
  await rpc('mark_payment', pid, today);
  const s = await rpc('get_month_summary', hid, prevY, prevM);
  eq([s.payments[0].paid_on, s.payments[0].marked_by], [today, priya.id], 'marked');
  await rpc('mark_payment', pid, null);
  eq((await rpc('get_month_summary', hid, prevY, prevM)).payments[0].paid_on, null, 'unmarked');
});
await check('reopen keeps Paid marks; re-close carries them to the new figures', async () => {
  await as(priya);
  const pid = (await rpc('get_month_summary', hid, prevY, prevM)).payments[0].id;
  await rpc('mark_payment', pid, today);
  await expectError(() => rpc('reopen_month', hid, prevY, prevM), /Only the Owner/);
  await as(arun);
  await rpc('reopen_month', hid, prevY, prevM);
  let s = await rpc('get_month_summary', hid, prevY, prevM);
  eq(s.status, 'reopened', 'reopened');
  eq([s.payments.length, s.payments[0].paid_on, s.payments[0].paid_amount_paise], [1, today, 25000], 'mark kept while reopened');
  await db.query("update public.expenses set amount = 600 where description = 'Last month gas'");
  await rpc('close_month', hid, prevY, prevM);
  s = await rpc('get_month_summary', hid, prevY, prevM);
  eq([s.status, s.total_paise], ['closed', 60000], 'recalculated');
  eq(s.payments.map((p) => [p.from, p.to, p.amount_paise, p.paid_amount_paise, p.paid_on]),
    [[arun.id, priya.id, 30000, 25000, today]], 'mark carried over with what was paid');
  await rpc('mark_payment', s.payments[0].id, today);
  eq((await rpc('get_month_summary', hid, prevY, prevM)).payments[0].paid_amount_paise, 30000, 'topped up to full');
});
await check('a paid payment that is no longer owed stays visible with amount 0', async () => {
  await as(arun);
  await rpc('reopen_month', hid, prevY, prevM);
  await db.query("update public.expenses set paid_by = $1 where description = 'Last month gas'", [arun.id]);
  await rpc('close_month', hid, prevY, prevM);
  const s = await rpc('get_month_summary', hid, prevY, prevM);
  eq(s.payments.map((p) => [p.from, p.to, p.amount_paise, p.paid_amount_paise]).sort(),
    [[arun.id, priya.id, 0, 30000], [priya.id, arun.id, 30000, null]].sort(), 'old paid row kept, new direction added');
  const zero = s.payments.find((p) => p.amount_paise === 0);
  await expectError(() => rpc('mark_payment', zero.id, today), /Nothing is owed/);
  await rpc('reopen_month', hid, prevY, prevM);
  await db.query("update public.expenses set paid_by = $1 where description = 'Last month gas'", [priya.id]);
  await rpc('close_month', hid, prevY, prevM);
  eq((await rpc('get_month_summary', hid, prevY, prevM)).payments.map((p) => [p.amount_paise, p.paid_amount_paise]),
    [[30000, 30000]], 'back to one fully paid row');
});

console.log('\nRoles & categories');
await check('owner-only category management', async () => {
  await as(priya);
  await expectError(() => db.query('insert into public.categories (household_id, name) values ($1, $2)', [hid, 'Pets']), /row-level security|permission to add/);
  await as(arun);
  await db.query('insert into public.categories (household_id, name, sort_order) values ($1, $2, 10)', [hid, 'Pets']);
  await db.query("update public.categories set name = 'Groceries & Fruit' where id = $1", [catId]);
  await expectError(() => db.query('insert into public.categories (household_id, name) values ($1, $2)', [hid, 'pets']), /duplicate key/);
});
await check('owner changes roles; viewer promoted joins the split', async () => {
  await as(arun);
  const vm = await one('select id from public.household_members where user_id = $1 and removed_at is null', [vik.id]);
  await rpc('change_member_role', vm.id, 'member');
  eq((await rpc('get_month_summary', hid, ty, tm)).participant_count, 3, 'three participants');
  await rpc('change_member_role', vm.id, 'viewer');
  const om = await one("select id from public.household_members where role = 'owner'");
  await expectError(() => rpc('change_member_role', om.id, 'viewer'), /Owner's role/);
  await expectError(() => rpc('remove_member', om.id), /cannot be removed/);
});
await check('owner sees pending invite links', async () => {
  await as(arun);
  const t = await rpc('create_invite', hid, 'viewer', 'Mum');
  const rows = (await db.query("select token, label from public.household_invites where status = 'pending' and expires_at > now()")).rows;
  eq(rows, [{ token: t, label: 'Mum' }], 'pending visible to owner');
});
await check('removed member loses access but stays in this month\'s split', async () => {
  await as(arun);
  const pm = await one('select id from public.household_members where user_id = $1 and removed_at is null', [priya.id]);
  await rpc('remove_member', pm.id);
  eq((await rpc('get_month_summary', hid, ty, tm)).participant_count, 2, 'still a participant this month');
  await as(priya);
  eq((await one('select count(*)::int as n from public.expenses')).n, 0, 'no access');
  await expectError(() => insertExpense('10', 'After removal', priya.id), /row-level security|permission to add/);
});

await check('later joiners are never added to earlier months', async () => {
  // Make Arun/Priya/Vik founding members three months ago, then a newcomer joins today.
  const back = (n) => { const d = new Date(Date.UTC(ty, tm - 1 - n, 1)); return d.toISOString().slice(0, 10); };
  await service();
  await db.query("update public.household_members set joined_at = $1::date where user_id = any($2)", [back(3), [arun.id, priya.id, vik.id]]);
  const late = { id: '55555555-5555-5555-5555-555555555555', email: 'late@example.com', name: 'Late' };
  await db.query('insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)', [late.id, late.email, { display_name: 'Late' }]);
  await as(arun);
  const t = await rpc('create_invite', hid, 'member', 'Late');
  await as(late);
  await rpc('accept_invite', t);
  await as(arun);
  await insertExpense('900.00', 'Very old bill', arun.id, back(5));
  const [y5, m5] = back(5).split('-').map(Number);
  const s5 = await rpc('get_month_summary', hid, y5, m5);
  eq(s5.participant_count, 2, 'founding owner/members only (Vik is a viewer)');
  assert(!s5.people.some((p) => p.user_id === late.id), 'newcomer not in backdated month');
  const [y3, m3] = back(3).split('-').map(Number);
  assert(!(await rpc('get_month_summary', hid, y3, m3)).people.some((p) => p.user_id === late.id), 'newcomer not in month 3');
  assert((await rpc('get_month_summary', hid, ty, tm)).people.some((p) => p.user_id === late.id), 'newcomer in current month');
});

console.log('\nCategory order & delete, several expenses at once');
const catOrder = async () => (await db.query('select id from public.categories where household_id = $1 order by sort_order, name', [hid])).rows.map((r) => r.id);
const usage = async () => Object.fromEntries((await db.query('select * from public.category_usage($1)', [hid])).rows.map((r) => [r.category_id, r]));

await check('only the owner reorders categories, and only with the full list', async () => {
  await as(arun);
  const ids = await catOrder();
  await as(vik);
  await expectError(() => rpc('reorder_categories', hid, [...ids].reverse()), /Only the Owner/);
  await as(arun);
  await expectError(() => rpc('reorder_categories', hid, ids.slice(1)), /category list changed/);
  await expectError(() => rpc('reorder_categories', hid, [ids[0], ...ids.slice(0, -1)]), /category list changed/);
  await rpc('reorder_categories', hid, [...ids].reverse());
  eq(await catOrder(), [...ids].reverse(), 'new order saved');
  await as(outsider);
  await expectError(() => rpc('reorder_categories', hid, ids), /Only the Owner/);
});

await check('category usage counts expenses and closed-month ones', async () => {
  await as(arun);
  const u = await usage();
  eq(Object.keys(u).length, (await catOrder()).length, 'one row per category');
  assert(u[catId].expense_count > 0, 'Groceries is used');
  await as(outsider);
  eq((await db.query('select * from public.category_usage($1)', [hid])).rows.length, 0, 'outsider sees nothing');
});

await check('delete moves expenses to the chosen category, with history', async () => {
  await as(arun);
  const temp = (await one("insert into public.categories (household_id, name, sort_order) values ($1, 'Temp', 99) returning id", [hid])).id;
  const unused = (await one("insert into public.categories (household_id, name, sort_order) values ($1, 'Unused', 100) returning id", [hid])).id;
  const exp = (await insertExpense('75.00', 'Temp thing', arun.id, today, { category: temp })).rows[0];
  await as(vik);
  await expectError(() => rpc('delete_category', temp, catId), /Only the Owner/);
  await as(arun);
  await expectError(() => rpc('delete_category', temp, null), /Choose another category/);
  await expectError(() => rpc('delete_category', temp, temp), /Choose another category/);
  await rpc('delete_category', temp, catId);
  eq((await one('select category_id from public.expenses where id = $1', [exp.id])).category_id, catId, 'expense moved');
  const h = await one("select changed_by, changes from public.expense_history where expense_id = $1 and action = 'updated'", [exp.id]);
  eq(h.changes.category_id, { from: temp, to: catId }, 'move recorded in history');
  eq(h.changed_by, arun.id, 'recorded as the owner');
  assert(!(await catOrder()).includes(temp), 'category gone');
  await rpc('delete_category', unused, null);
  assert(!(await catOrder()).includes(unused), 'unused category deleted without a target');
});

await check('delete is refused while any of its expenses is in a closed month', async () => {
  await as(arun);
  const locked = Object.values(await usage()).find((r) => r.locked_count > 0);
  assert(locked, 'a closed month with expenses exists');
  const other = (await catOrder()).find((id) => id !== locked.category_id);
  await expectError(() => rpc('delete_category', locked.category_id, other), /closed months/);
  assert((await catOrder()).includes(locked.category_id), 'still there');
});

await check('several expenses in one insert: all saved, or none if one is invalid', async () => {
  await as(arun);
  const before = (await one('select count(*)::int as n from public.expenses where household_id = $1', [hid])).n;
  const multi = (rows) => db.query(
    `insert into public.expenses (household_id, amount, description, category_id, expense_date, paid_by)
     select $1, (r->>'amount')::numeric, r->>'description', $2, (r->>'date')::date, $3 from jsonb_array_elements($4::jsonb) r`,
    [hid, catId, arun.id, JSON.stringify(rows)]);
  await multi([{ amount: '10', description: 'Milk', date: today }, { amount: '20', description: 'Bread', date: today }]);
  await expectError(() => multi([{ amount: '30', description: 'Eggs', date: today }, { amount: '40', description: 'Future', date: tomorrow }]), /future/i);
  eq((await one('select count(*)::int as n from public.expenses where household_id = $1', [hid])).n, before + 2, 'only the valid batch saved');
  const logged = await one("select count(*)::int as n from public.expenses where description in ('Milk','Bread') and logged_by = $1", [arun.id]);
  eq(logged.n, 2, 'logged_by set on every row');
});

console.log('\nActivity log');
const log = async (expenseId) => (await db.query(
  'select action, changed_by, changes, snapshot from public.expense_history where expense_id = $1 order by seq', [expenseId])).rows;

await check('adding, editing and deleting are all logged, with who and a snapshot', async () => {
  await as(arun);
  const exp = (await insertExpense('120.00', 'Bread', arun.id, today, { note: 'bakery' })).rows[0];
  await db.query("update public.expenses set amount = 150 where id = $1", [exp.id]);
  await db.query('delete from public.expenses where id = $1', [exp.id]);
  const rows = await log(exp.id);
  eq(rows.map((r) => r.action), ['created', 'updated', 'deleted'], 'three entries, kept after the delete');
  assert(rows.every((r) => r.changed_by === arun.id), 'each entry names who did it');
  eq(rows[0].snapshot, { amount: 120, description: 'Bread', category_id: catId, expense_date: today, paid_by: arun.id, note: 'bakery', split: null }, 'added snapshot');
  eq(rows[1].snapshot.amount, 150, 'edit snapshot has the new amount');
  eq(rows[1].changes.amount, { from: 120, to: 150 }, 'edit changes');
  eq(rows[2].snapshot.amount, 150, 'delete snapshot has what was deleted');
});

await check('the log is readable by every member, not outsiders, and nobody can write it', async () => {
  await as(vik);
  assert((await one('select count(*)::int as n from public.expense_history where household_id = $1', [hid])).n > 0, 'viewer reads the log');
  await expectError(() => db.query("insert into public.expense_history (expense_id, household_id, action) values (gen_random_uuid(), $1, 'deleted')", [hid]), /permission denied/);
  await as(arun);
  await expectError(() => db.query('delete from public.expense_history where household_id = $1', [hid]), /permission denied/);
  await expectError(() => db.query("update public.expense_history set changed_by = null where household_id = $1", [hid]), /permission denied/);
  await as(outsider);
  eq((await one('select count(*)::int as n from public.expense_history where household_id = $1', [hid])).n, 0, 'outsider sees nothing');
});

await check('a refused delete (closed month) leaves no log entry', async () => {
  await as(arun);
  const locked = await one('select id from public.expenses where household_id = $1 and public.is_month_locked(household_id, expense_date) limit 1', [hid]);
  assert(locked, 'an expense in a closed month exists');
  await expectError(() => db.query('delete from public.expenses where id = $1', [locked.id]), /closed/i);
  assert(!(await log(locked.id)).some((r) => r.action === 'deleted'), 'no deleted entry');
});

await check('migration backfills snapshots of older entries as they were at the time', async () => {
  await as(arun);
  const exp = (await insertExpense('300.00', 'Gas refill', arun.id, today)).rows[0];
  await db.query('update public.expenses set amount = 320 where id = $1', [exp.id]);
  await db.query("update public.expenses set description = 'Gas cylinder' where id = $1", [exp.id]);
  const expected = (await log(exp.id)).map((r) => r.snapshot);
  eq(expected.map((s) => [s.amount, s.description]), [[300, 'Gas refill'], [320, 'Gas refill'], [320, 'Gas cylinder']], 'trigger snapshots');
  await service();
  await db.query('update public.expense_history set snapshot = null where expense_id = $1', [exp.id]);
  await db.exec(readFileSync(join(migDir, '20261119000006_activity_log.sql'), 'utf8')); // re-runnable
  // 0006's backfill predates splits, so compare without that key; then put the later migrations back.
  const noSplit = ({ split: _s, ...rest }) => rest;
  eq((await log(exp.id)).map((r) => r.snapshot), expected.map(noSplit), 'backfilled snapshots match');
  for (const f of readdirSync(migDir).filter((f) => f.endsWith('.sql') && f > '20261119000006').sort()) {
    await db.exec(readFileSync(join(migDir, f), 'utf8'));
  }
});

console.log('\nMembers add only; change requests');
const late = { id: '55555555-5555-5555-5555-555555555555', email: 'late@example.com' }; // an active Member (joined above)
const request = (expenseId, kind, changes, reason) =>
  rpc('request_expense_change', expenseId, kind, JSON.stringify(changes), reason);
const crStatus = async (id) => (await one('select status, decided_by, decision_note from public.change_requests where id = $1', [id]));

await check('a Member can add expenses but not edit or delete them; the Owner can', async () => {
  await as(late);
  const exp = (await insertExpense('60.00', 'Snacks', late.id)).rows[0];
  eq((await db.query('update public.expenses set amount = 70 where id = $1', [exp.id])).affectedRows, 0, 'member edit changes nothing');
  eq((await db.query('delete from public.expenses where id = $1', [exp.id])).affectedRows, 0, 'member delete changes nothing');
  eq(Number((await one('select amount from public.expenses where id = $1', [exp.id])).amount), 60, 'unchanged');
  await as(arun);
  eq((await db.query('update public.expenses set amount = 65 where id = $1', [exp.id])).affectedRows, 1, 'owner edits');
});

await check('change requests are validated when raised', async () => {
  await as(late);
  const exp = (await insertExpense('90.00', 'Fruits', late.id)).rows[0];
  await expectError(() => request(exp.id, 'edit', { amount: 90 }, 'typo'), /Nothing to change/);
  await expectError(() => request(exp.id, 'edit', { amount: -5 }, 'typo'), /amount between/);
  await expectError(() => request(exp.id, 'edit', { expense_date: tomorrow }, 'typo'), /future/);
  await expectError(() => request(exp.id, 'edit', { logged_by: late.id }, 'typo'), /Unknown field/);
  await expectError(() => request(exp.id, 'edit', { amount: 95 }, '  '), /short reason/);
  const id = await request(exp.id, 'edit', { amount: '95', description: 'Fruits', note: '' }, 'Typed 90 by mistake');
  const cr = await one('select kind, changes, expense_snapshot, requested_by, status from public.change_requests where id = $1', [id]);
  eq(cr.changes, { amount: 95 }, 'only real changes kept');
  eq([cr.kind, cr.requested_by, cr.status, cr.expense_snapshot.amount], ['edit', late.id, 'pending', 90], 'request row');
  await expectError(() => request(exp.id, 'delete', {}, 'again'), /already a pending request/);
  await as(vik);
  await expectError(() => request(exp.id, 'delete', {}, 'viewer'), /not found/);
  await as(outsider);
  await expectError(() => request(exp.id, 'delete', {}, 'outsider'), /not found/);
  eq((await one('select count(*)::int as n from public.change_requests')).n, 0, 'outsider sees no requests');
  await expectError(() => db.query("insert into public.change_requests (household_id, expense_id, kind, expense_snapshot, reason, requested_by) values ($1, gen_random_uuid(), 'delete', '{}', 'x', $2)", [hid, outsider.id]), /permission denied/);
});

await check('only the Owner decides; approving applies the edit and logs it', async () => {
  await as(late);
  const exp = (await insertExpense('200.00', 'Water cans', late.id)).rows[0];
  const id = await request(exp.id, 'edit', { amount: 240, note: 'two extra cans' }, 'Forgot two cans');
  await expectError(() => rpc('decide_change_request', id, true, null), /Only the Owner/);
  await as(arun);
  await rpc('decide_change_request', id, true, null);
  const e = await one('select amount, note, logged_by from public.expenses where id = $1', [exp.id]);
  eq([Number(e.amount), e.note, e.logged_by], [240, 'two extra cans', late.id], 'applied, logged_by kept');
  eq((await crStatus(id)).status, 'approved', 'approved');
  const h = await one("select changed_by, changes from public.expense_history where expense_id = $1 and action = 'updated'", [exp.id]);
  eq([h.changed_by, h.changes.amount], [arun.id, { from: 200, to: 240 }], 'activity log shows the Owner applying it');
  await expectError(() => rpc('decide_change_request', id, false, 'late'), /already been approved/);
});

await check('delete requests, rejections and cancelling', async () => {
  await as(late);
  const a = (await insertExpense('15.00', 'Duplicate tea', late.id)).rows[0];
  const b = (await insertExpense('25.00', 'Coffee', late.id)).rows[0];
  const c = (await insertExpense('35.00', 'Juice', late.id)).rows[0];
  const delId = await request(a.id, 'delete', {}, 'Added twice');
  const rejId = await request(b.id, 'delete', {}, 'Not shared');
  const canId = await request(c.id, 'edit', { amount: 30 }, 'Price was 30');
  await as(arun);
  await rpc('decide_change_request', delId, true, null);
  assert(!(await one('select id from public.expenses where id = $1', [a.id])), 'expense deleted');
  eq((await one("select changed_by from public.expense_history where expense_id = $1 and action = 'deleted'", [a.id])).changed_by, arun.id, 'delete logged as the Owner');
  await expectError(() => rpc('decide_change_request', rejId, false, ' '), /reason for rejecting/);
  await rpc('decide_change_request', rejId, false, 'It is shared, we both drank it');
  eq((await crStatus(rejId)).decision_note, 'It is shared, we both drank it', 'rejection reason kept');
  assert(await one('select id from public.expenses where id = $1', [b.id]), 'rejected: expense kept');
  await expectError(() => rpc('cancel_change_request', canId), /can no longer be cancelled/);
  await as(late);
  await rpc('cancel_change_request', canId);
  eq((await crStatus(canId)).status, 'cancelled', 'requester cancelled');
  eq(Number((await one('select amount from public.expenses where id = $1', [c.id])).amount), 35, 'cancelled: unchanged');
});

await check('approving a change in a closed month is refused and the request stays pending', async () => {
  await as(late);
  const locked = await one('select id from public.expenses where household_id = $1 and public.is_month_locked(household_id, expense_date) limit 1', [hid]);
  const id = await request(locked.id, 'delete', {}, 'Wrong month');
  await as(arun);
  await expectError(() => rpc('decide_change_request', id, true, null), /closed/);
  eq((await crStatus(id)).status, 'pending', 'still pending');
  assert(await one('select id from public.expenses where id = $1', [locked.id]), 'expense kept');
  await rpc('decide_change_request', id, false, 'Month is closed');
});

console.log('\nAI Insight limits');
await check('5 insights a day per household; failures don\'t count; only the creator saves', async () => {
  await service();
  await db.query('delete from public.ai_insights');
  await as(vik); // Viewers can generate too
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await rpc('claim_ai_insight', hid, ty, tm));
  await expectError(() => rpc('claim_ai_insight', hid, ty, tm), /today's 5 AI Insights/);
  await as(late);
  await expectError(() => rpc('complete_ai_insight', ids[0], JSON.stringify({ headline: 'x' }), null), /can no longer be saved/);
  await as(vik);
  await rpc('complete_ai_insight', ids[0], null, 'API error');
  const again = await rpc('claim_ai_insight', hid, ty, tm);
  await rpc('complete_ai_insight', again, JSON.stringify({ headline: 'Groceries are up' }), null);
  await expectError(() => rpc('complete_ai_insight', again, JSON.stringify({ headline: 'twice' }), null), /can no longer be saved/);
  await expectError(() => rpc('complete_ai_insight', ids[1], JSON.stringify({ big: 'x'.repeat(5000) }), null), /too long/);
  eq((await one("select content from public.ai_insights where id = $1", [again])).content, { headline: 'Groceries are up' }, 'saved');
  await as(outsider);
  await expectError(() => rpc('claim_ai_insight', hid, ty, tm), /not a member/);
  eq((await one('select count(*)::int as n from public.ai_insights')).n, 0, 'outsider reads nothing');
  eq(await rpc('ai_insights_used_today', hid), 0, 'outsider gets no count');
});

console.log('\nUneven split, start month, budgets, month totals');
const shareOf = (s, uid) => s.people.find((p) => p.user_id === uid)?.share_paise ?? 0;
const splitExpense = (amount, desc, split, by = arun) => db.query(
  `insert into public.expenses (household_id, amount, description, category_id, expense_date, paid_by, split)
   values ($1, $2, $3, $4, $5, $6, $7) returning *`, [hid, amount, desc, catId, today, by.id, split === null ? null : JSON.stringify(split)]);

await check('percentage split: exact paise that add up, largest remainder', async () => {
  await as(arun);
  const e = (await splitExpense('100.01', 'Party snacks', { mode: 'percent', shares: { [arun.id]: 33.33, [late.id]: 66.67 } })).rows[0];
  eq(e.split.paise, { [arun.id]: 3333, [late.id]: 6668 }, 'paise');
  eq(e.split.shares, { [arun.id]: 33.33, [late.id]: 66.67 }, 'shares kept as entered');
  const tiny = (await splitExpense('0.01', 'One paisa', { mode: 'percent', shares: { [arun.id]: 50, [late.id]: 50 } })).rows[0];
  eq(Object.values(tiny.split.paise).reduce((a, b) => a + b, 0), 1, 'never loses or invents a paisa');
  const eqSplit = (await splitExpense('10.00', 'Equal one', { mode: 'equal', shares: {} })).rows[0];
  eq(eqSplit.split, null, "'equal' is stored as no split");
});

await check('split validation', async () => {
  await as(arun);
  await expectError(() => splitExpense('100', 'x', { mode: 'percent', shares: { [arun.id]: 60, [late.id]: 30 } }), /add up to 90%, not 100%/);
  await expectError(() => splitExpense('100', 'x', { mode: 'amount', shares: { [arun.id]: 60, [late.id]: 30 } }), /adds up to ₹90.00, but the expense is ₹100.00/);
  await expectError(() => splitExpense('100', 'x', { mode: 'amount', shares: { [arun.id]: 50, [vik.id]: 50 } }), /must be an Owner or Member/);
  await expectError(() => splitExpense('100', 'x', { mode: 'amount', shares: { [arun.id]: -10, [late.id]: 110 } }), /zero or more/);
  await expectError(() => splitExpense('100', 'x', { mode: 'thirds', shares: {} }), /Choose how to split/);
  await expectError(() => splitExpense('100', 'x', { mode: 'percent', shares: { [arun.id]: 0 } }), /at least one person/);
});

await check('settlement adds each person’s exact split share; equal expenses still split equally', async () => {
  await as(arun);
  const before = await rpc('get_month_summary', hid, ty, tm);
  await splitExpense('300.00', 'Late’s birthday cake', { mode: 'amount', shares: { [arun.id]: 0, [late.id]: 300 } });
  const after = await rpc('get_month_summary', hid, ty, tm);
  eq(shareOf(after, late.id) - shareOf(before, late.id), 30000, 'all of it on Late');
  eq(shareOf(after, arun.id) - shareOf(before, arun.id), 0, 'nothing on Arun');
  eq(after.total_paise - before.total_paise, 30000, 'total');
  eq(after.equal_split_paise, before.equal_split_paise, 'equal pool unchanged');
  eq(after.people.reduce((a, p) => a + p.share_paise, 0), after.total_paise, 'shares add up to the total');
  eq(after.people.reduce((a, p) => a + p.balance_paise, 0), 0, 'balances net to zero');
});

await check('editing the amount re-spreads a % split; an amount split must still add up', async () => {
  await as(arun);
  const pct = (await splitExpense('200.00', 'Shared cab', { mode: 'percent', shares: { [arun.id]: 25, [late.id]: 75 } })).rows[0];
  const upd = (await db.query('update public.expenses set amount = 400 where id = $1 returning split', [pct.id])).rows[0];
  eq(upd.split.paise, { [arun.id]: 10000, [late.id]: 30000 }, 're-spread');
  const amt = (await splitExpense('200.00', 'Shared dinner', { mode: 'amount', shares: { [arun.id]: 50, [late.id]: 150 } })).rows[0];
  await expectError(() => db.query('update public.expenses set amount = 250 where id = $1', [amt.id]), /adds up to ₹200.00, but the expense is ₹250.00/);
  await db.query(`update public.expenses set split = null where id = $1`, [amt.id]);
  const h = await one("select changes from public.expense_history where expense_id = $1 and action = 'updated' order by seq desc limit 1", [amt.id]);
  eq([h.changes.split.from.mode, h.changes.split.to], ['amount', null], 'split change in the activity log');
});

await check('nothing before the start month: no expenses, no closing; totals start there', async () => {
  await service();
  const start = `${prevY}-${String(prevM).padStart(2, '0')}-01`;
  await db.query('update public.households set start_month = $1 where id = $2', [start, hid]);
  await as(arun);
  const before = new Date(Date.UTC(prevY, prevM - 2, 15)).toISOString().slice(0, 10);
  await expectError(() => insertExpense('10', 'Too early', arun.id, before), /records start in/);
  const [by, bm] = before.split('-').map(Number);
  await expectError(() => rpc('close_month', hid, by, bm), /records start in/);
  const rows = (await db.query("select * from public.month_totals($1, $2::date - 400, $3::date)", [hid, today, today])).rows;
  eq(rows.map((r) => [r.year, r.month]), [[prevY, prevM], [ty, tm]], 'from the start month to this month');
  assert(rows.every((r) => Number(r.total_paise) >= 0), 'totals');
  await as(outsider);
  eq((await db.query('select * from public.month_totals($1, $2::date - 60, $2::date)', [hid, today])).rows.length, 0, 'outsider gets nothing');
  await service();
  await db.query("update public.households set start_month = (date_trunc('month', now()) - interval '12 months')::date where id = $1", [hid]);
});

await check('category budgets: Owner sets them, Members cannot', async () => {
  await as(arun);
  await db.query('update public.categories set monthly_budget = 8000 where id = $1', [catId]);
  await expectError(() => db.query('update public.categories set monthly_budget = -5 where id = $1', [catId]), /monthly_budget_check/);
  await as(late);
  eq((await db.query('update public.categories set monthly_budget = 1 where id = $1', [catId])).affectedRows, 0, 'member changes nothing');
  eq(Number((await one('select monthly_budget from public.categories where id = $1', [catId])).monthly_budget), 8000, 'budget kept');
});

console.log('\nInterim settlements');
const recordPay = (from, to, amount, paidOn = today, y = ty, m = tm, note = null) =>
  rpc('record_interim_payment', hid, y, m, from.id, to.id, amount, paidOn, note);
const balanceOf = (s, uid) => s.people.find((p) => p.user_id === uid)?.balance_paise ?? 0;
const owed = (s, from, to) => s.transfers.filter((t) => t.from === from && t.to === to).reduce((a, t) => a + t.amount_paise, 0);

await check('a payment made mid-month reduces what is still owed', async () => {
  await as(arun);
  const before = await rpc('get_month_summary', hid, ty, tm);
  const debtor = before.transfers[0];
  assert(debtor, 'someone owes someone this month');
  const from = { id: debtor.from }; const to = { id: debtor.to };
  await as(debtor.from === late.id ? late : arun);
  await recordPay(from, to, '100.00', today, ty, tm, 'UPI');
  await as(arun);
  const after = await rpc('get_month_summary', hid, ty, tm);
  eq(owed(after, debtor.from, debtor.to), owed(before, debtor.from, debtor.to) - 10000, 'still owed drops by ₹100');
  eq(balanceOf(after, debtor.from) - balanceOf(before, debtor.from), 10000, 'payer balance up');
  eq(balanceOf(after, debtor.to) - balanceOf(before, debtor.to), -10000, 'receiver balance down');
  eq(after.total_paise, before.total_paise, 'spending unchanged');
  eq(after.people.reduce((a, p) => a + p.balance_paise, 0), 0, 'balances still net to zero');
  const ip = after.interim_payments.at(-1);
  eq([ip.from, ip.to, ip.amount_paise, ip.note], [debtor.from, debtor.to, 10000, 'UPI'], 'listed with the month');
  eq(after.people.find((p) => p.user_id === debtor.from).sent_paise, 10000, 'sent_paise');
});

await check('who can record an interim payment, and what is checked', async () => {
  await as(vik); // a Viewer, not part of the payment
  await expectError(() => recordPay(late, arun, '50'), /Only the payer, the receiver or the Owner/);
  await as(arun);
  await expectError(() => recordPay(vik, arun, '50'), /Owners or Members/);
  await expectError(() => recordPay(arun, arun, '50'), /two different people/);
  await expectError(() => recordPay(late, arun, '0'), /amount between/);
  await expectError(() => recordPay(late, arun, '10.555'), /amount between/);
  await expectError(() => recordPay(late, arun, '50', tomorrow), /Paid date/);
  const [ny, nm] = [tm === 12 ? ty + 1 : ty, tm === 12 ? 1 : tm + 1];
  await expectError(() => recordPay(late, arun, '50', today, ny, nm), /hasn't started/);
  await as(outsider);
  await expectError(() => recordPay(late, arun, '50'), /not a member/);
  await as(late); // the payer can record it, and so can the Owner for someone else
  const id = await recordPay(late, arun, '25.50');
  await as(arun);
  const id2 = await recordPay(late, arun, '10');
  await as(late);
  await expectError(() => rpc('delete_interim_payment', id2), /Only whoever recorded it, or the Owner/);
  await rpc('delete_interim_payment', id);
  await as(arun);
  await rpc('delete_interim_payment', id2);
  await expectError(() => db.query("insert into public.interim_payments (household_id, year, month, from_user, to_user, amount, paid_on, recorded_by) values ($1, $2, $3, $4, $5, 1, $6, $4)", [hid, ty, tm, late.id, arun.id, today]), /permission denied/);
});

await check('closing a month settles what is left after interim payments; closed months are locked', async () => {
  await as(arun);
  await rpc('reopen_month', hid, prevY, prevM);
  const open = await rpc('get_month_summary', hid, prevY, prevM);
  const t = open.transfers[0];
  assert(t && t.amount_paise > 5000, 'something is owed last month');
  await recordPay({ id: t.from }, { id: t.to }, '50.00', prevDate, prevY, prevM);
  await rpc('close_month', hid, prevY, prevM);
  const closed = await rpc('get_month_summary', hid, prevY, prevM);
  const row = closed.payments.find((p) => p.from === t.from && p.to === t.to);
  eq(row.amount_paise, t.amount_paise - 5000, 'final payment is what is left');
  eq(closed.interim_payments.length, 1, 'interim payment kept in the closed snapshot');
  await expectError(() => recordPay({ id: t.from }, { id: t.to }, '1', prevDate, prevY, prevM), /month is closed/);
  await expectError(() => rpc('delete_interim_payment', closed.interim_payments[0].id), /month is closed/);
});

console.log('\nReceipt scans');
await check('20 scans a day per household for Owner and Members; failures don\'t count; Viewers and outsiders refused', async () => {
  await service();
  await db.query('delete from public.receipt_scans');
  await as(vik);
  await expectError(() => rpc('claim_receipt_scan', hid), /Only the Owner and Members/);
  await as(late);
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push(await rpc('claim_receipt_scan', hid));
  await expectError(() => rpc('claim_receipt_scan', hid), /today's 20 receipt scans/);
  await as(arun);
  await expectError(() => rpc('complete_receipt_scan', ids[0], 3, null), /can no longer be updated/);
  await as(late);
  await rpc('complete_receipt_scan', ids[0], null, 'The free AI is busy');
  const again = await rpc('claim_receipt_scan', hid);
  await rpc('complete_receipt_scan', again, 9999, null);
  await expectError(() => rpc('complete_receipt_scan', again, 1, null), /can no longer be updated/);
  eq(await one('select status, item_count, error from public.receipt_scans where id = $1', [again]), { status: 'done', item_count: 500, error: null }, 'clamped count');
  eq(await one('select status, item_count, error from public.receipt_scans where id = $1', [ids[0]]), { status: 'failed', item_count: null, error: 'The free AI is busy' }, 'failure');
  eq(await rpc('receipt_scans_used_today', hid), 20, 'pending + done count, failed does not');
  await as(vik);
  eq(await rpc('receipt_scans_used_today', hid), 20, 'Viewers can see the count');
  await as(outsider);
  await expectError(() => rpc('claim_receipt_scan', hid), /Only the Owner and Members/);
  eq((await one('select count(*)::int as n from public.receipt_scans')).n, 0, 'outsider reads nothing');
  eq(await rpc('receipt_scans_used_today', hid), 0, 'outsider gets no count');
  await service();
  await db.query('delete from public.receipt_scans');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
