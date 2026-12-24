create type campaign_type as enum ('awards','contest','poll');
create type vote_model as enum ('paid','free');
create type campaign_status as enum ('draft','scheduled','live','paused','ended','settled','cancelled');
create type contestant_status as enum ('pending','approved','rejected','disqualified');
create type payment_status as enum ('pending','success','failed','cancelled');
create type ledger_kind as enum ('prize','organiser','withdrawal','reversal');
create type ledger_status as enum ('pending','paid','failed','cancelled');

-- One row. Change the vote price here and every app picks it up.
create table app_config (
  id int primary key default 1 check (id = 1),
  vote_price int not null default 500 check (vote_price > 0),
  platform_fee_pct int not null default 10 check (platform_fee_pct between 0 and 100),
  min_withdrawal int not null default 1000,
  max_votes_per_payment int not null default 2000,
  dispute_window_hours int not null default 48
);
insert into app_config default values;

create table profiles (
  id uuid primary key,                       -- same id as auth.users. No foreign key, so payment history survives account deletion.
  name text not null default '',
  email text not null default '',
  phone text not null default '',
  avatar_url text,
  bio text not null default '',
  goals text[] not null default '{}',
  topics text[] not null default '{}',
  points int not null default 0 check (points >= 0),
  streak int not null default 0,
  last_check_in timestamptz,
  referral_code text not null unique,
  referred_by uuid references profiles(id) on delete set null,
  deleted_at timestamptz,
  setup_done boolean not null default false,
  verified boolean not null default false,
  created_at timestamptz not null default now()
);

create table payout_accounts (
  user_id uuid primary key references profiles(id) on delete cascade,
  method text not null check (method in ('momo','bank')),
  provider text not null,
  number text not null,
  name text not null,
  paystack_recipient_code text not null,
  changed_at timestamptz,                    -- set when an account is replaced, not on the first save
  created_at timestamptz not null default now()
);

create table campaigns (
  id uuid primary key default gen_random_uuid(),
  organiser_id uuid not null references profiles(id),
  title text not null check (char_length(title) between 4 and 70),
  description text not null default '',
  rules text not null default '',
  type campaign_type not null,
  topic text not null,
  vote_model vote_model not null,
  vote_price int not null default 0,        -- copied from app_config when published
  platform_fee_pct int not null default 0,  -- copied from app_config when published
  cover_art text not null default 'weave',
  cover_image_url text,
  status campaign_status not null default 'draft',
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  split_organiser int not null default 35,
  split_first int not null default 30,
  split_second int not null default 15,
  split_third int not null default 10,
  extra_prizes text[] not null default '{"","",""}',
  results_visibility text not null default 'live' check (results_visibility in ('live','ranks','hidden')),
  applications_open boolean not null default false,
  featured_until timestamptz,
  on_hold boolean not null default false,   -- set by an admin while a dispute is checked
  settled_at timestamptz,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index on campaigns (status, ends_at);
create index on campaigns (organiser_id);

create table categories (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  name text not null,
  position int not null default 0
);

create table contestants (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  category_id uuid not null references categories(id),
  user_id uuid references profiles(id) on delete set null,  -- the account that gets the prize
  name text not null,
  tagline text not null default '',
  bio text not null default '',
  photo_url text,
  code text not null unique check (code ~ '^[A-Z0-9]{4,8}$'),
  status contestant_status not null default 'approved',
  votes int not null default 0 check (votes >= 0),
  votes_notified int not null default 0,
  last_vote_notice timestamptz,
  created_at timestamptz not null default clock_timestamp()  -- keeps the order the host typed them in
);
create index on contestants (campaign_id, category_id, votes desc);
create unique index one_waiting_application on contestants (campaign_id, user_id) where status = 'pending';

create table payments (
  reference text primary key,
  contestant_id uuid not null references contestants(id),
  campaign_id uuid not null references campaigns(id),
  user_id uuid references profiles(id) on delete set null,  -- null for guests
  email text not null,
  voter_name text,
  voter_phone text,
  anonymous boolean not null default false,
  votes int not null check (votes > 0),
  amount int not null check (amount > 0),
  status payment_status not null default 'pending',
  authorization_url text,
  return_url text not null,
  paystack_id bigint unique,
  refund_state text check (refund_state in ('needed','sent','done','failed')),
  refund_attempt_at timestamptz,
  checked_at timestamptz,                    -- last time we asked Paystack about it
  created_at timestamptz not null default now(),
  confirmed_at timestamptz
);
create index on payments (contestant_id, status);
create index on payments (campaign_id, status, confirmed_at);
create index on payments (user_id, created_at desc);

-- The primary key is what stops a second free vote, even with two requests at once.
create table free_votes (
  user_id uuid not null references profiles(id) on delete cascade,
  category_id uuid not null references categories(id) on delete cascade,
  contestant_id uuid not null references contestants(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, category_id)
);

-- A wallet balance is always the sum of these rows. Never store a balance.
create table ledger (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id),
  kind ledger_kind not null,
  title text not null,
  detail text not null default '',
  amount int not null,                       -- negative for withdrawals
  status ledger_status not null default 'paid',
  campaign_id uuid references campaigns(id),
  contestant_id uuid references contestants(id),
  transfer_reference text unique,
  transfer_sent_at timestamptz,              -- set just before the transfer is sent, so it can no longer be cancelled
  created_at timestamptz not null default now()
);
create index on ledger (user_id, created_at desc);
create unique index one_prize_each on ledger (campaign_id, contestant_id) where kind = 'prize';
create unique index one_organiser_share on ledger (campaign_id) where kind = 'organiser';

-- Prizes for contestants who have no account yet.
create table unclaimed_prizes (
  contestant_id uuid primary key references contestants(id),
  campaign_id uuid not null references campaigns(id),
  amount int not null,
  claimed_by uuid references profiles(id),
  created_at timestamptz not null default now()
);

create table campaign_updates (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now()
);
create table saved_campaigns (
  user_id uuid references profiles(id) on delete cascade,
  campaign_id uuid references campaigns(id) on delete cascade,
  primary key (user_id, campaign_id)
);
create table notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  kind text not null check (kind in ('vote','campaign','money','reward')),
  title text not null,
  body text not null,
  href text,
  read boolean not null default false,
  created_at timestamptz not null default now()
);
create index on notifications (user_id, created_at desc);
create table push_tokens (token text primary key, user_id uuid not null references profiles(id) on delete cascade);
create table mission_claims (
  user_id uuid references profiles(id) on delete cascade,
  mission_id text,
  primary key (user_id, mission_id)
);
create table shares (
  user_id uuid references profiles(id) on delete cascade,
  contestant_id uuid references contestants(id) on delete cascade,
  primary key (user_id, contestant_id)
);
create table reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid references profiles(id) on delete set null,
  target_type text not null check (target_type in ('campaign','contestant')),
  target_id uuid not null,
  reason text not null,
  detail text not null default '',
  status text not null default 'open',
  created_at timestamptz not null default now()
);
create table idempotency_keys (
  key text not null,
  caller text not null,                      -- the user id, or the IP address for guests
  route text not null,
  status int,                                -- empty while the first request is still running
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (key, caller)
);

-- Makes a profile the first time someone logs in. Also called by GET /me for people who joined before this was installed.
create function ensure_profile(p_user uuid) returns void language plpgsql security definer set search_path = public as $$
declare u record; code text;
begin
  if exists (select 1 from profiles where id = p_user) then return; end if;
  select id, email, raw_user_meta_data as meta into u from auth.users where id = p_user;
  if not found then return; end if;
  for attempt in 1..20 loop
    code := upper(substr(md5(u.id::text || clock_timestamp()::text || attempt), 1, 8));
    insert into profiles (id, name, email, avatar_url, referral_code)
    values (u.id, left(coalesce(u.meta->>'full_name', u.meta->>'name', ''), 50), coalesce(u.email, ''), u.meta->>'avatar_url', code)
    on conflict do nothing;
    if exists (select 1 from profiles where id = p_user) then return; end if;
  end loop;
end $$;
create function handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform ensure_profile(new.id);
  return new;
end $$;
create trigger on_auth_user_created_abato after insert on auth.users for each row execute function handle_new_user();

-- The app never reads tables directly, so nobody gets a policy. This server connects as the owner.
do $$ declare t text; begin
  foreach t in array array['app_config','profiles','payout_accounts','campaigns','categories','contestants','payments','free_votes','ledger','unclaimed_prizes',
    'campaign_updates','saved_campaigns','notifications','push_tokens','mission_claims','shares','reports','idempotency_keys','schema_migrations'] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- Public bucket for photos. Skipped where Supabase Storage does not exist, such as in tests.
do $$ begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('uploads', 'uploads', true) on conflict (id) do nothing;
  end if;
end $$;
