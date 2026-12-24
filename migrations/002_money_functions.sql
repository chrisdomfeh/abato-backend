-- Call when Paystack confirms a payment. Safe to call many times for the same reference.
-- Returns: credited, already_done, wrong_amount, refund_needed or unknown.
create function confirm_payment(p_reference text, p_amount int, p_paystack_id bigint) returns text
language plpgsql security definer set search_path = public as $$
declare p payments; c campaigns; k contestants;
begin
  select * into p from payments where reference = p_reference for no key update;
  if not found then return 'unknown'; end if;
  if p.status = 'success' or p.refund_state is not null then return 'already_done'; end if;

  select * into c from campaigns where id = p.campaign_id for no key update;
  select * into k from contestants where id = p.contestant_id for no key update;

  -- The person paid, but the votes cannot count. Give the money back.
  if p_amount <> p.amount or c.status not in ('live','paused') or k.status <> 'approved' then
    update payments set status = 'failed', refund_state = 'needed', paystack_id = p_paystack_id, confirmed_at = now()
      where reference = p_reference;
    return case when p_amount <> p.amount then 'wrong_amount' else 'refund_needed' end;
  end if;

  update payments set status = 'success', paystack_id = p_paystack_id, confirmed_at = now() where reference = p_reference;
  update contestants set votes = votes + p.votes where id = p.contestant_id;
  if p.user_id is not null then
    update profiles set points = points + least(p.votes, 50) * 2 where id = p.user_id;
  end if;
  return 'credited';
end $$;

-- Pays one campaign. Matches src/lib/prizes.ts.
create function settle_campaign(p_campaign uuid) returns text
language plpgsql security definer set search_path = public as $$
declare c campaigns; cat record; w record; gross bigint; total bigint := 0; n int; places bigint[]; each_share bigint;
begin
  select * into c from campaigns where id = p_campaign for no key update;
  if not found then return 'unknown'; end if;
  if c.status = 'settled' then return 'already_done'; end if;
  if c.status <> 'ended' then return 'not_ended'; end if;
  if c.on_hold then return 'on_hold'; end if;

  if c.vote_model = 'paid' then
    for cat in select id from categories where campaign_id = c.id loop
      select coalesce(sum(votes), 0)::bigint * c.vote_price into gross
        from contestants where category_id = cat.id and status = 'approved';
      total := total + gross;
      select count(*) into n from contestants where category_id = cat.id and status = 'approved' and votes > 0;
      continue when gross = 0 or n = 0;

      places := array[gross * c.split_first / 100, gross * c.split_second / 100, gross * c.split_third / 100];
      -- Places nobody fills go to first place.
      if n < 3 then places[1] := places[1] + places[3]; places[3] := 0; end if;
      if n < 2 then places[1] := places[1] + places[2]; places[2] := 0; end if;

      for w in
        select id, user_id, r, count(*) over (partition by r) as tied
        from (select id, user_id, rank() over (order by votes desc) as r
              from contestants where category_id = cat.id and status = 'approved' and votes > 0) ranked
        where r <= 3
      loop
        -- Tied contestants add up the places they cover and split them equally.
        select floor(coalesce(sum(places[i]), 0) / w.tied) into each_share  -- floor: sum() returns a decimal
          from generate_series(w.r, least(3, w.r + w.tied - 1)) as i;
        continue when each_share = 0;
        if w.user_id is not null then
          insert into ledger (user_id, kind, title, detail, amount, campaign_id, contestant_id)
          values (w.user_id, 'prize', (array['First','Second','Third'])[w.r] || ' place prize', c.title, each_share, c.id, w.id);
        else
          insert into unclaimed_prizes (contestant_id, campaign_id, amount) values (w.id, c.id, each_share);
        end if;
      end loop;
    end loop;

    if total * c.split_organiser / 100 > 0 then
      insert into ledger (user_id, kind, title, detail, amount, campaign_id)
      values (c.organiser_id, 'organiser', 'Host share', c.title, total * c.split_organiser / 100, c.id);
    end if;
  end if;
  update campaigns set status = 'settled', settled_at = now() where id = c.id;
  return 'settled';
end $$;

create function wallet_balance(p_user uuid) returns bigint language sql stable set search_path = public as $$
  select coalesce(sum(amount), 0) from ledger
  where user_id = p_user and (status = 'paid' or (kind = 'withdrawal' and status = 'pending'));
$$;

-- Takes the money out of the balance first. Send the Paystack transfer afterwards.
create function start_withdrawal(p_user uuid, p_amount int) returns uuid
language plpgsql security definer set search_path = public as $$
declare a payout_accounts; new_id uuid := gen_random_uuid();
begin
  perform 1 from profiles where id = p_user for no key update;  -- one withdrawal at a time per person
  select * into a from payout_accounts where user_id = p_user;
  if not found then raise exception 'no_payout_account'; end if;
  if p_amount < (select min_withdrawal from app_config) then raise exception 'below_minimum'; end if;
  if p_amount > wallet_balance(p_user) then raise exception 'insufficient_funds'; end if;
  insert into ledger (id, user_id, kind, title, detail, amount, status, transfer_reference)
  values (new_id, p_user, 'withdrawal', 'Withdrawal', a.provider || ' ending ' || right(a.number, 4), -p_amount, 'pending', 'wd-' || new_id);
  return new_id;
end $$;

-- Voids paid votes when a contestant is removed or a campaign is cancelled.
create function mark_refunds(p_campaign uuid, p_contestant uuid default null) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update payments set refund_state = 'needed'
    where campaign_id = p_campaign and status = 'success' and refund_state is null
      and (p_contestant is null or contestant_id = p_contestant);
  get diagnostics n = row_count;
  return n;
end $$;

-- Only this server may run these. Supabase opens functions to everyone by default.
do $$ declare f regprocedure; role_name text; begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('confirm_payment','settle_campaign','wallet_balance','start_withdrawal','mark_refunds','ensure_profile','handle_new_user') loop
    execute format('revoke execute on function %s from public', f);
    foreach role_name in array array['anon','authenticated'] loop
      if exists (select 1 from pg_roles where rolname = role_name) then execute format('revoke execute on function %s from %I', f, role_name); end if;
    end loop;
  end loop;
end $$;
