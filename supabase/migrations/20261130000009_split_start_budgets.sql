-- Uneven splits, a household start month, category budgets and month totals (2026-11-30).
-- Applied on top of 0001–0008, which are already live: run this file once in the Supabase SQL Editor.
--
-- * Uneven split: an expense can be split by percentage or by amount between chosen Owner/Members.
--   No split (null) = today's rule: equal among everyone taking part that month.
-- * Start month: the household's records begin in its start month (October 2026 for existing households).
--   Earlier months are hidden in the app, can't get expenses and can't be closed.
-- * Category budgets: the Owner can set a monthly budget per category (dashboard progress bars).
-- * month_totals(): monthly totals for the dashboard trend chart.

-- 1. Start month -------------------------------------------------------------------------------
alter table public.households add column if not exists start_month date;
update public.households set start_month = date '2026-10-01' where start_month is null;
alter table public.households
  alter column start_month set default (date_trunc('month', (now() at time zone 'Asia/Kolkata'))::date),
  alter column start_month set not null;
alter table public.households drop constraint if exists households_start_month_first_day;
alter table public.households add constraint households_start_month_first_day check (extract(day from start_month) = 1);

create or replace function public.household_start(p_household uuid) returns date
language sql stable security definer set search_path = public as $$
  select start_month from households where id = p_household
$$;

-- 2. Uneven split ------------------------------------------------------------------------------
-- Stored as {"mode": "percent"|"amount", "shares": {"<user id>": number, ...}, "paise": {"<user id>": int, ...}}.
-- The client sends mode + shares; expenses_guard checks them and works out "paise" (exact shares that
-- always add up to the amount), so the settlement only has to add them up.
alter table public.expenses add column if not exists split jsonb;

-- Checks and normalises a split for an expense of p_amount. Returns null for "equal".
-- p_check_people: confirm everyone named is an active Owner/Member (skipped when the split didn't change,
-- so an old expense stays editable after someone leaves).
create or replace function public.normalise_split(p_household uuid, p_amount numeric, p_split jsonb, p_check_people boolean)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_mode text;
  v_total_paise bigint := round(p_amount * 100);
  v_sum numeric := 0;
  v_shares jsonb := '{}'::jsonb;
  v_paise jsonb := '{}'::jsonb;
  k text;
  v numeric;
  r record;
begin
  if p_split is null or jsonb_typeof(p_split) <> 'object' or coalesce(p_split ->> 'mode', 'equal') = 'equal' then
    return null;
  end if;
  v_mode := p_split ->> 'mode';
  if v_mode not in ('percent', 'amount') then
    raise exception 'Choose how to split: equally, by percentage or by amount.' using errcode = '23514';
  end if;
  if jsonb_typeof(p_split -> 'shares') <> 'object' then
    raise exception 'Enter each person''s share.' using errcode = '23514';
  end if;

  for k, v in select key, case when jsonb_typeof(value) in ('number', 'string') then nullif(value #>> '{}', '')::numeric end
              from jsonb_each(p_split -> 'shares') loop
    if v is null or v < 0 then
      raise exception 'Shares must be zero or more.' using errcode = '23514';
    end if;
    if v <> round(v, 2) then
      raise exception 'Use at most 2 decimal places in a share.' using errcode = '23514';
    end if;
    if v = 0 then continue; end if;
    if k !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Unknown person in the split.' using errcode = '23514';
    end if;
    if p_check_people and not exists (
      select 1 from household_members where household_id = p_household and user_id = k::uuid
        and role in ('owner', 'member') and removed_at is null
    ) then
      raise exception 'Everyone in the split must be an Owner or Member of this household.' using errcode = '23514';
    end if;
    v_shares := v_shares || jsonb_build_object(k, v);
    v_sum := v_sum + v;
  end loop;

  if v_shares = '{}'::jsonb then
    raise exception 'Give at least one person a share.' using errcode = '23514';
  end if;

  if v_mode = 'percent' then
    if v_sum <> 100 then
      raise exception 'The percentages add up to %, not 100%%.', (case when v_sum = trunc(v_sum) then trunc(v_sum)::text else rtrim(v_sum::text, '0') end) || '%' using errcode = '23514';
    end if;
    -- Largest remainder: floor each share, then give the leftover paise to the biggest fractions.
    for r in
      with s as (
        select key as uid, value::numeric as pct,
               v_total_paise * value::numeric / 100 as exact
        from jsonb_each_text(v_shares)
      ), f as (
        select uid, floor(exact)::bigint as fl, exact - floor(exact) as frac from s
      ), ranked as (
        select uid, fl, row_number() over (order by frac desc, uid) as rn,
               v_total_paise - sum(fl) over () as leftover
        from f
      )
      select uid, fl + case when rn <= leftover then 1 else 0 end as paise from ranked
    loop
      v_paise := v_paise || jsonb_build_object(r.uid, r.paise);
    end loop;
  else
    if v_sum <> p_amount then
      raise exception 'The split adds up to ₹%, but the expense is ₹%.',
        trim(to_char(v_sum, 'FM99999990.00')), trim(to_char(p_amount, 'FM99999990.00')) using errcode = '23514';
    end if;
    select jsonb_object_agg(key, round(value::numeric * 100)::bigint) into v_paise from jsonb_each_text(v_shares);
  end if;

  return jsonb_build_object('mode', v_mode, 'shares', v_shares, 'paise', v_paise);
end
$$;

-- 3. Expense guard: + start month, + split -------------------------------------------------------
create or replace function public.expenses_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op in ('UPDATE', 'DELETE') and is_month_locked(old.household_id, old.expense_date) then
    raise exception 'This month is closed. Ask the Owner to reopen it before changing its expenses.'
      using errcode = 'P0001';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  -- BEFORE triggers run ahead of RLS WITH CHECK, so reject non-writers here with a clear message.
  if auth.uid() is not null and not can_write_household(new.household_id) then
    raise exception 'You do not have permission to add or edit expenses in this household.'
      using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    new.logged_by  := coalesce(auth.uid(), new.logged_by);
    new.created_at := now();
  else
    new.household_id := old.household_id;
    new.logged_by    := old.logged_by;
    new.created_at   := old.created_at;
  end if;

  if is_month_locked(new.household_id, new.expense_date) then
    raise exception 'That month is closed. Ask the Owner to reopen it before adding expenses to it.'
      using errcode = 'P0001';
  end if;

  new.description := btrim(coalesce(new.description, ''));
  new.note        := nullif(btrim(coalesce(new.note, '')), '');
  new.updated_at  := now();

  if new.description = '' then
    raise exception 'Description is required.' using errcode = '23514';
  end if;

  if new.expense_date > ist_today() then
    raise exception 'Expense date cannot be in the future.' using errcode = '23514';
  end if;

  if (tg_op = 'INSERT' or new.expense_date is distinct from old.expense_date)
     and new.expense_date < household_start(new.household_id) then
    raise exception 'This household''s records start in %. Pick a date from then on.',
      to_char(household_start(new.household_id), 'FMMonth YYYY') using errcode = '23514';
  end if;

  if not exists (select 1 from categories where id = new.category_id and household_id = new.household_id) then
    raise exception 'Category does not belong to this household.' using errcode = '23514';
  end if;

  if (tg_op = 'INSERT' or new.paid_by is distinct from old.paid_by) and not exists (
    select 1 from household_members
    where household_id = new.household_id and user_id = new.paid_by
      and role in ('owner', 'member') and removed_at is null
  ) then
    raise exception 'Paid by must be an Owner or Member of this household.' using errcode = '23514';
  end if;

  -- Re-worked out on every write, so a changed amount re-spreads a percentage split
  -- (and an amount split that no longer adds up is refused).
  new.split := normalise_split(new.household_id, new.amount, new.split,
    tg_op = 'INSERT' or (new.split -> 'shares') is distinct from (old.split -> 'shares'));

  return new;
end
$$;

-- 4. Activity log: snapshot and edit diff include the split --------------------------------------
create or replace function public.expense_snapshot(e public.expenses) returns jsonb
language sql immutable set search_path = public as $$
  select jsonb_build_object(
    'amount', e.amount, 'description', e.description, 'category_id', e.category_id,
    'expense_date', e.expense_date, 'paid_by', e.paid_by, 'note', e.note,
    'split', case when e.split is null then null
                  else jsonb_build_object('mode', e.split -> 'mode', 'shares', e.split -> 'shares') end)
$$;
revoke all on function public.expense_snapshot(public.expenses) from public, anon, authenticated;

create or replace function public.expenses_record_history() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_changes jsonb := '{}'::jsonb;
  v_old_split jsonb;
  v_new_split jsonb;
begin
  if tg_op = 'INSERT' then
    insert into expense_history (expense_id, household_id, action, changed_by, snapshot)
    values (new.id, new.household_id, 'created', new.logged_by, expense_snapshot(new));
    return new;
  end if;

  if tg_op = 'DELETE' then
    if exists (select 1 from households where id = old.household_id) then
      insert into expense_history (expense_id, household_id, action, changed_by, snapshot)
      values (old.id, old.household_id, 'deleted', auth.uid(), expense_snapshot(old));
    end if;
    return old;
  end if;

  if new.amount is distinct from old.amount then
    v_changes := v_changes || jsonb_build_object('amount', jsonb_build_object('from', old.amount, 'to', new.amount));
  end if;
  if new.description is distinct from old.description then
    v_changes := v_changes || jsonb_build_object('description', jsonb_build_object('from', old.description, 'to', new.description));
  end if;
  if new.category_id is distinct from old.category_id then
    v_changes := v_changes || jsonb_build_object('category_id', jsonb_build_object('from', old.category_id, 'to', new.category_id));
  end if;
  if new.expense_date is distinct from old.expense_date then
    v_changes := v_changes || jsonb_build_object('expense_date', jsonb_build_object('from', old.expense_date, 'to', new.expense_date));
  end if;
  if new.paid_by is distinct from old.paid_by then
    v_changes := v_changes || jsonb_build_object('paid_by', jsonb_build_object('from', old.paid_by, 'to', new.paid_by));
  end if;
  if new.note is distinct from old.note then
    v_changes := v_changes || jsonb_build_object('note', jsonb_build_object('from', old.note, 'to', new.note));
  end if;
  v_old_split := expense_snapshot(old) -> 'split';
  v_new_split := expense_snapshot(new) -> 'split';
  if v_new_split is distinct from v_old_split then
    v_changes := v_changes || jsonb_build_object('split', jsonb_build_object('from', v_old_split, 'to', v_new_split));
  end if;

  if v_changes <> '{}'::jsonb then
    insert into expense_history (expense_id, household_id, action, changed_by, changes, snapshot)
    values (new.id, new.household_id, 'updated', auth.uid(), v_changes, expense_snapshot(new));
  end if;
  return new;
end
$$;

-- 5. Settlement: equal-split expenses as before, plus each person's exact share of split expenses ---
create or replace function public.compute_settlement(p_household uuid, p_year int, p_month int)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_start  date := make_date(p_year, p_month, 1);
  v_end    date := (make_date(p_year, p_month, 1) + interval '1 month')::date;
  v_total  bigint;
  v_equal  bigint;
  v_n      int;
  v_base   bigint;
  v_rem    bigint;
  v_people jsonb;
  v_transfers jsonb := '[]'::jsonb;
  d_ids uuid[];  d_amt bigint[];
  c_ids uuid[];  c_amt bigint[];
  i int := 1;  j int := 1;
  v_pay bigint;
  v_fallback boolean := false;
  v_founding date;
begin
  select coalesce(sum((amount * 100)::bigint), 0),
         coalesce(sum((amount * 100)::bigint) filter (where split is null), 0)
  into v_total, v_equal
  from expenses
  where household_id = p_household and expense_date >= v_start and expense_date < v_end;

  select count(distinct user_id) into v_n
  from household_members
  where household_id = p_household
    and role in ('owner', 'member')
    and (joined_at at time zone 'Asia/Kolkata')::date < v_end
    and (removed_at is null or (removed_at at time zone 'Asia/Kolkata')::date >= v_start);

  -- Expenses backdated to before anyone joined: split among the founding Owner/Members
  -- (those who joined in the household's first month), never people who joined later.
  if v_n = 0 then
    v_fallback := true;
    select date_trunc('month', min(joined_at) at time zone 'Asia/Kolkata')::date into v_founding
    from household_members where household_id = p_household;
    select count(distinct user_id) into v_n
    from household_members
    where household_id = p_household and role in ('owner', 'member')
      and date_trunc('month', joined_at at time zone 'Asia/Kolkata')::date = v_founding;
  end if;

  -- Only equal-split expenses are shared out equally; split ones go to the people named in them.
  v_base := case when v_n > 0 then v_equal / v_n else 0 end;
  v_rem  := case when v_n > 0 then v_equal % v_n else 0 end;

  with participants as (
    select user_id, row_number() over (order by min(joined_at), user_id) as rn
    from household_members
    where household_id = p_household
      and role in ('owner', 'member')
      and case when v_fallback then date_trunc('month', joined_at at time zone 'Asia/Kolkata')::date = v_founding
               else (joined_at at time zone 'Asia/Kolkata')::date < v_end
                    and (removed_at is null or (removed_at at time zone 'Asia/Kolkata')::date >= v_start)
          end
    group by user_id
  ),
  paid as (
    select paid_by as user_id, sum((amount * 100)::bigint) as paise
    from expenses
    where household_id = p_household and expense_date >= v_start and expense_date < v_end
    group by paid_by
  ),
  custom as (
    select s.key::uuid as user_id, sum(s.value::bigint) as paise
    from expenses e, jsonb_each_text(e.split -> 'paise') s
    where e.household_id = p_household and e.expense_date >= v_start and e.expense_date < v_end
      and e.split is not null
    group by s.key
  ),
  people as (
    select u.user_id,
           pr.display_name,
           coalesce(pd.paise, 0) as paid,
           case when pt.rn is null then 0
                when pt.rn <= v_rem then v_base + 1
                else v_base end + coalesce(cu.paise, 0) as share,
           pt.rn is not null as is_participant,
           coalesce(pt.rn, 1000000) as ord
    from (select user_id from participants union select user_id from paid union select user_id from custom) u
    join profiles pr on pr.id = u.user_id
    left join participants pt on pt.user_id = u.user_id
    left join paid pd on pd.user_id = u.user_id
    left join custom cu on cu.user_id = u.user_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'user_id', user_id,
           'display_name', display_name,
           'paid_paise', paid,
           'share_paise', share,
           'balance_paise', paid - share,
           'is_participant', is_participant
         ) order by ord, display_name), '[]'::jsonb)
  into v_people
  from people;

  -- Greedy match: largest debtor pays largest creditor. Gives at most (people - 1)
  -- payments, and exactly one payment for a two-person household.
  select coalesce(array_agg(uid order by amt desc, uid), '{}'), coalesce(array_agg(amt order by amt desc, uid), '{}')
  into d_ids, d_amt
  from (select (e ->> 'user_id')::uuid as uid, -(e ->> 'balance_paise')::bigint as amt
        from jsonb_array_elements(v_people) e where (e ->> 'balance_paise')::bigint < 0) s;

  select coalesce(array_agg(uid order by amt desc, uid), '{}'), coalesce(array_agg(amt order by amt desc, uid), '{}')
  into c_ids, c_amt
  from (select (e ->> 'user_id')::uuid as uid, (e ->> 'balance_paise')::bigint as amt
        from jsonb_array_elements(v_people) e where (e ->> 'balance_paise')::bigint > 0) s;

  while i <= coalesce(array_length(d_ids, 1), 0) and j <= coalesce(array_length(c_ids, 1), 0) loop
    v_pay := least(d_amt[i], c_amt[j]);
    v_transfers := v_transfers || jsonb_build_array(
      jsonb_build_object('from', d_ids[i], 'to', c_ids[j], 'amount_paise', v_pay));
    d_amt[i] := d_amt[i] - v_pay;
    c_amt[j] := c_amt[j] - v_pay;
    if d_amt[i] = 0 then i := i + 1; end if;
    if c_amt[j] = 0 then j := j + 1; end if;
  end loop;

  return jsonb_build_object(
    'year', p_year,
    'month', p_month,
    'total_paise', v_total,
    'equal_split_paise', v_equal,
    'participant_count', v_n,
    'people', v_people,
    'transfers', v_transfers,
    'computed_at', now()
  );
end
$$;

-- 6. Months before the start can't be closed ------------------------------------------------------
create or replace function public.close_month(p_household uuid, p_year int, p_month int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_household_owner(p_household) then
    raise exception 'Only the Owner can close a month.' using errcode = '42501';
  end if;
  if make_date(p_year, p_month, 1) < household_start(p_household) then
    raise exception 'This household''s records start in %. There is nothing to close before that.',
      to_char(household_start(p_household), 'FMMonth YYYY') using errcode = 'P0001';
  end if;
  if make_date(p_year, p_month, 1) >= date_trunc('month', ist_today())::date then
    raise exception 'A month can be closed once it has ended.' using errcode = 'P0001';
  end if;
  if exists (select 1 from month_closures where household_id = p_household
             and year = p_year and month = p_month and status = 'closed') then
    raise exception 'This month is already closed.' using errcode = 'P0001';
  end if;
  perform close_month_internal(p_household, p_year, p_month, auth.uid());
end
$$;

-- 7. Category budgets (Owner sets; RLS categories_update is already Owner-only) ---------------------
alter table public.categories add column if not exists monthly_budget numeric(12, 2);
alter table public.categories drop constraint if exists categories_monthly_budget_check;
alter table public.categories add constraint categories_monthly_budget_check
  check (monthly_budget is null or (monthly_budget > 0 and monthly_budget <= 10000000));

-- 8. Month totals for the trend chart (months from the start month on; empty months as 0) ----------
create or replace function public.month_totals(p_household uuid, p_from date, p_to date)
returns table (year int, month int, total_paise bigint)
language sql stable security definer set search_path = public as $$
  select extract(year from m)::int, extract(month from m)::int,
         coalesce((select sum((e.amount * 100)::bigint) from expenses e
                   where e.household_id = p_household
                     and e.expense_date >= m::date and e.expense_date < (m + interval '1 month')::date), 0)
  from generate_series(
         greatest(date_trunc('month', p_from)::date, household_start(p_household))::timestamp,
         date_trunc('month', p_to)::date::timestamp,
         interval '1 month') m
  where is_household_member(p_household)
    and p_to - p_from <= 800  -- at most ~2 years per call
  order by m
$$;

-- Grants ----------------------------------------------------------------------------------------
grant insert (split), update (split) on public.expenses to authenticated;
grant update (monthly_budget) on public.categories to authenticated;
revoke all on function public.normalise_split(uuid, numeric, jsonb, boolean) from public, anon, authenticated;
revoke all on function public.household_start(uuid), public.month_totals(uuid, date, date) from public, anon;
grant execute on function public.household_start(uuid), public.month_totals(uuid, date, date) to authenticated;

-- Check: expenses dated before October 2026, which the app no longer shows or settles (expect 0).
select count(*) as expenses_before_start_month
from public.expenses e join public.households h on h.id = e.household_id
where e.expense_date < h.start_month;
