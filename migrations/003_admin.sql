-- Everything the admin dashboard needs. Runs by itself when the server starts.
create table admins (
  user_id uuid primary key references profiles(id) on delete cascade,
  role text not null check (role in ('owner','manager','support')),
  added_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
-- Written in the same transaction as the change it describes. There is no way to edit it from the dashboard.
create table admin_log (
  id bigint generated always as identity primary key,
  admin_id uuid references profiles(id) on delete set null,
  action text not null,
  target_type text not null,
  target_id text not null,
  target_name text not null default '',
  reason text not null default '',
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index on admin_log (created_at desc);
create index on admin_log (target_type, target_id);
-- Problems a person should look at. The same open problem is counted instead of listed again.
create table alerts (
  id uuid primary key default gen_random_uuid(),
  event text not null,
  ref text not null default '',
  data jsonb not null default '{}',
  times int not null default 1,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index one_open_alert on alerts (event, ref) where resolved_at is null;
create table job_runs (name text primary key, last_run timestamptz not null, last_ok timestamptz, error text);
create table announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  body text not null,
  href text,
  audience text not null,
  people int not null,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table app_config add column payments_paused boolean not null default false, add column withdrawals_paused boolean not null default false;
alter table profiles add column suspended_at timestamptz, add column admin_note text not null default '';
alter table campaigns add column admin_note text not null default '';
alter table reports add column resolution text not null default '', add column closed_at timestamptz;
create index on payments (created_at desc);
create index on payments (confirmed_at);
create index on ledger (kind, status, created_at desc);
create index on profiles (created_at desc);
create index on campaigns (created_at desc);

-- Gives one payment back and takes its votes away. A failed refund is tried again.
create function refund_payment(p_reference text) returns text
language plpgsql security definer set search_path = public as $$
declare p payments; c campaigns;
begin
  select * into p from payments where reference = p_reference for no key update;
  if not found then return 'unknown'; end if;
  if p.refund_state = 'failed' then
    update payments set refund_state = 'needed', refund_attempt_at = null where reference = p_reference;
    return 'retry';
  end if;
  if p.status <> 'success' or p.refund_state is not null then return 'not_refundable'; end if;
  select * into c from campaigns where id = p.campaign_id for no key update;
  -- The money has already gone to the winners.
  if c.status = 'settled' then return 'settled'; end if;
  update payments set refund_state = 'needed' where reference = p_reference;
  update contestants set votes = greatest(0, votes - p.votes), votes_notified = least(votes_notified, greatest(0, votes - p.votes)) where id = p.contestant_id;
  return 'refunding';
end $$;

do $$ declare t text; role_name text; begin
  foreach t in array array['admins','admin_log','alerts','job_runs','announcements'] loop execute format('alter table public.%I enable row level security', t); end loop;
  revoke execute on function refund_payment(text) from public;
  foreach role_name in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then execute format('revoke execute on function refund_payment(text) from %I', role_name); end if;
  end loop;
end $$;
