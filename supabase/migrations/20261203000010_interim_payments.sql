-- Interim settlements (2026-12-03): record a payment between two people during a month, before it is closed.
-- Applied on top of 0001–0009, which are already live: run this file once in the Supabase SQL Editor.
--
-- Example: mid-November Priya pays Arun ₹5,000 towards what she owes. Recording it moves ₹5,000 off her
-- balance, so "who pays whom" then shows only what is still owed. When the Owner closes the month, the final
-- settlement is worked out after these payments; they stay listed with the month.
-- Who can record: the payer, the receiver or the Owner (same rule as marking a payment paid).
-- Who can delete: whoever recorded it, or the Owner. Not in a closed month.

create table if not exists public.interim_payments (
  id          uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  year        int not null check (year between 2000 and 2100),
  month       int not null check (month between 1 and 12),
  from_user   uuid not null references public.profiles (id),
  to_user     uuid not null references public.profiles (id),
  amount      numeric(12, 2) not null check (amount > 0 and amount <= 10000000),
  paid_on     date not null,
  note        text check (note is null or char_length(note) <= 200),
  recorded_by uuid not null references public.profiles (id),
  recorded_at timestamptz not null default now(),
  check (from_user <> to_user)
);
create index if not exists interim_payments_month on public.interim_payments (household_id, year, month);

alter table public.interim_payments enable row level security;
drop policy if exists interim_payments_select on public.interim_payments;
create policy interim_payments_select on public.interim_payments for select to authenticated
  using (public.is_household_member(household_id));
-- Writes only through the functions below.
revoke all on public.interim_payments from anon, authenticated;
grant select on public.interim_payments to authenticated;

create or replace function public.record_interim_payment(
  p_household uuid, p_year int, p_month int, p_from uuid, p_to uuid, p_amount numeric, p_paid_on date, p_note text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_first date;
  v_id uuid;
begin
  if not is_household_member(p_household) then
    raise exception 'You are not a member of this household.' using errcode = '42501';
  end if;
  if auth.uid() not in (p_from, p_to) and not is_household_owner(p_household) then
    raise exception 'Only the payer, the receiver or the Owner can record this payment.' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_from = p_to then
    raise exception 'Choose two different people.' using errcode = '22023';
  end if;
  if exists (
    select 1 from unnest(array[p_from, p_to]) u(id)
    where not exists (select 1 from household_members m where m.household_id = p_household and m.user_id = u.id
                        and m.role in ('owner', 'member'))
  ) then
    raise exception 'Both people must be Owners or Members of this household.' using errcode = '22023';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 10000000 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter an amount between ₹0.01 and ₹1,00,00,000.' using errcode = '22023';
  end if;
  v_first := make_date(p_year, p_month, 1);
  if v_first < household_start(p_household) then
    raise exception 'This household''s records start in %.', to_char(household_start(p_household), 'FMMonth YYYY') using errcode = '22023';
  end if;
  if v_first > date_trunc('month', ist_today())::date then
    raise exception 'That month hasn''t started yet.' using errcode = '22023';
  end if;
  if exists (select 1 from month_closures where household_id = p_household and year = p_year and month = p_month and status = 'closed') then
    raise exception 'That month is closed. Use Mark as paid on the final settlement instead.' using errcode = 'P0001';
  end if;
  if p_paid_on is null or p_paid_on < v_first or p_paid_on > ist_today() then
    raise exception 'Paid date must be between the start of that month and today.' using errcode = '22023';
  end if;
  if char_length(coalesce(p_note, '')) > 200 then
    raise exception 'Keep the note under 200 characters.' using errcode = '22023';
  end if;

  insert into interim_payments (household_id, year, month, from_user, to_user, amount, paid_on, note, recorded_by)
  values (p_household, p_year, p_month, p_from, p_to, p_amount, p_paid_on, nullif(btrim(coalesce(p_note, '')), ''), auth.uid())
  returning id into v_id;
  return v_id;
end
$$;

create or replace function public.delete_interim_payment(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  r interim_payments%rowtype;
begin
  select * into r from interim_payments where id = p_id;
  if not found or not is_household_member(r.household_id) then
    raise exception 'Payment not found.' using errcode = 'P0002';
  end if;
  if r.recorded_by <> auth.uid() and not is_household_owner(r.household_id) then
    raise exception 'Only whoever recorded it, or the Owner, can remove this payment.' using errcode = '42501';
  end if;
  if exists (select 1 from month_closures where household_id = r.household_id and year = r.year and month = r.month and status = 'closed') then
    raise exception 'That month is closed. Ask the Owner to reopen it first.' using errcode = 'P0001';
  end if;
  delete from interim_payments where id = p_id;
end
$$;

-- Settlement: as in 0009, plus interim payments (sent/received per person, balance after them, and the list).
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
  -- Payments already made during the month (interim settlements): money that has changed hands.
  sent as (
    select from_user as user_id, sum((amount * 100)::bigint) as paise
    from interim_payments
    where household_id = p_household and year = p_year and month = p_month
    group by from_user
  ),
  received as (
    select to_user as user_id, sum((amount * 100)::bigint) as paise
    from interim_payments
    where household_id = p_household and year = p_year and month = p_month
    group by to_user
  ),
  people as (
    select u.user_id,
           pr.display_name,
           coalesce(pd.paise, 0) as paid,
           case when pt.rn is null then 0
                when pt.rn <= v_rem then v_base + 1
                else v_base end + coalesce(cu.paise, 0) as share,
           coalesce(se.paise, 0) as sent,
           coalesce(re.paise, 0) as received,
           pt.rn is not null as is_participant,
           coalesce(pt.rn, 1000000) as ord
    from (select user_id from participants union select user_id from paid union select user_id from custom
          union select user_id from sent union select user_id from received) u
    join profiles pr on pr.id = u.user_id
    left join participants pt on pt.user_id = u.user_id
    left join paid pd on pd.user_id = u.user_id
    left join custom cu on cu.user_id = u.user_id
    left join sent se on se.user_id = u.user_id
    left join received re on re.user_id = u.user_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'user_id', user_id,
           'display_name', display_name,
           'paid_paise', paid,
           'share_paise', share,
           'sent_paise', sent,
           'received_paise', received,
           -- What is still owed: paid minus share, adjusted for money already paid back during the month.
           'balance_paise', paid - share + sent - received,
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
    'interim_payments', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', id, 'from', from_user, 'to', to_user, 'amount_paise', (amount * 100)::bigint,
               'paid_on', paid_on, 'note', note, 'recorded_by', recorded_by, 'recorded_at', recorded_at
             ) order by paid_on, recorded_at), '[]'::jsonb)
      from interim_payments where household_id = p_household and year = p_year and month = p_month),
    'computed_at', now()
  );
end
$$;

revoke all on function
  public.record_interim_payment(uuid, int, int, uuid, uuid, numeric, date, text),
  public.delete_interim_payment(uuid)
  from public, anon;
grant execute on function
  public.record_interim_payment(uuid, int, int, uuid, uuid, numeric, date, text),
  public.delete_interim_payment(uuid)
  to authenticated;
