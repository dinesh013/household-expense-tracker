-- receipt_scans (2026-12-06): "Read a receipt" on Add expenses.
-- Never edit this file once it has been deployed; add a new migration instead.
--
-- The receipt-scan Edge Function sends a bill photo or order screenshot to the AI, which suggests expense rows.
-- Nothing is saved until the person reviews the rows and taps Save (a normal expenses insert).
-- The image itself is never stored. This table only records that a scan happened, to cap free-API use:
-- up to 20 a day per household (IST). Owners and Members only, as they are the ones who can add expenses.

create table if not exists public.receipt_scans (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  status       text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  item_count   int check (item_count is null or item_count between 0 and 500),
  error        text check (error is null or char_length(error) <= 300),
  created_by   uuid not null references public.profiles (id),
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists receipt_scans_household on public.receipt_scans (household_id, created_at desc);

alter table public.receipt_scans enable row level security;
drop policy if exists receipt_scans_select on public.receipt_scans;
create policy receipt_scans_select on public.receipt_scans for select to authenticated
  using (public.is_household_member(household_id));
revoke all on public.receipt_scans from anon, authenticated;
grant select on public.receipt_scans to authenticated;

create or replace function public.receipt_scan_daily_limit() returns int
language sql immutable as $$ select 20 $$;

-- Scans used today (IST): finished ones, plus ones still running from the last 5 minutes.
create or replace function public.receipt_scans_used_today(p_household uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from receipt_scans
  where household_id = p_household and is_household_member(p_household)
    and (created_at at time zone 'Asia/Kolkata')::date = ist_today()
    and (status = 'done' or (status = 'pending' and created_at > now() - interval '5 minutes'))
$$;

-- Reserves one of today's scans. Returns the scan id.
create or replace function public.claim_receipt_scan(p_household uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if not can_write_household(p_household) then
    raise exception 'Only the Owner and Members can add expenses.' using errcode = '42501';
  end if;
  -- Serialise claims per household so two taps can't both take the last scan.
  perform pg_advisory_xact_lock(hashtext('receipt_scan:' || p_household::text));
  if receipt_scans_used_today(p_household) >= receipt_scan_daily_limit() then
    raise exception 'The household has used today''s % receipt scans. Try again tomorrow, or add the expenses by hand.', receipt_scan_daily_limit()
      using errcode = 'P0001';
  end if;
  insert into receipt_scans (household_id, created_by) values (p_household, auth.uid())
  returning id into v_id;
  return v_id;
end
$$;

-- Records how a claimed scan ended. Only its creator, only while pending.
create or replace function public.complete_receipt_scan(p_id uuid, p_item_count int, p_error text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update receipt_scans
  set status = case when p_error is null then 'done' else 'failed' end,
      item_count = case when p_error is null then greatest(0, least(coalesce(p_item_count, 0), 500)) end,
      error = left(p_error, 300), completed_at = now()
  where id = p_id and created_by = auth.uid() and status = 'pending'
    and created_at > now() - interval '5 minutes';
  if not found then
    raise exception 'This scan can no longer be updated.' using errcode = 'P0002';
  end if;
end
$$;

revoke all on function
  public.receipt_scans_used_today(uuid),
  public.claim_receipt_scan(uuid),
  public.complete_receipt_scan(uuid, int, text)
  from public, anon;
grant execute on function
  public.receipt_scan_daily_limit(),
  public.receipt_scans_used_today(uuid),
  public.claim_receipt_scan(uuid),
  public.complete_receipt_scan(uuid, int, text)
  to authenticated;
