-- prepared, not applied: requires owner authorization and ZARI-726 cutover approval.
-- Durable registration delivery for ZARI-799:
--   * The auth.users trigger persists a minimal, transactional outbox row in
--     public.zari_product_registration_events (logged table) instead of relying
--     on pg_net's UNLOGGED request queue. pg_net is used only as a best-effort
--     wake-up hint; its retries are NOT relied upon and are not claimed.
--   * Only the stable id, email and confirmation timestamps are serialized.
--   * The Vault webhook secret is required; the trigger fails closed before any
--     write or network call when it is absent.
--   * No extension is enabled here. pgmq/pg_cron are available but not
--     installed; enabling them requires separate owner authorization and rollback.
--   * The trigger binding itself is operator-owned and is intentionally not
--     recreated here.

create table if not exists public.zari_product_registration_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  email text not null,
  confirmed_at timestamptz not null,
  previous_confirmed_at timestamptz,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'succeeded', 'failed', 'dead')),
  attempt_count integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, confirmed_at)
);

alter table public.zari_product_registration_events enable row level security;

revoke all on table public.zari_product_registration_events
  from anon, authenticated, public;
grant select, insert, update, delete
  on table public.zari_product_registration_events
  to service_role;

create or replace function public.zari_product_registration_mautic_bridge()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  webhook_secret text;
  new_confirmed timestamptz;
  old_confirmed timestamptz;
  stable_email text;
  stable_user_id uuid;
begin
  stable_user_id := NEW.id;
  stable_email := NEW.email;
  new_confirmed := coalesce(NEW.email_confirmed_at, NEW.confirmed_at);
  if TG_OP = 'UPDATE' then
    old_confirmed := coalesce(OLD.email_confirmed_at, OLD.confirmed_at);
  end if;

  -- Fail closed before any durable write or network call when the scoped
  -- secret is absent or empty. Never coalesce to an empty string.
  select decrypted_secret into webhook_secret
  from vault.decrypted_secrets
  where name = 'zari_product_registration_mautic_bridge_secret'
  limit 1;

  if webhook_secret is null or btrim(webhook_secret) = '' then
    raise exception 'missing zari_product_registration_mautic_bridge_secret';
  end if;

  -- Only confirmed registrations are persisted. An UPDATE that does not
  -- cross the unconfirmed -> confirmed boundary is acknowledged and ignored.
  if new_confirmed is null then
    return NEW;
  end if;
  if TG_OP = 'UPDATE' and old_confirmed is not null then
    return NEW;
  end if;

  -- Guard null/empty email so an unexpected payload cannot raise and roll
  -- back the auth confirmation transaction. Such events are skipped (no secret
  -- leak, no partial write).
  if stable_email is null or btrim(stable_email) = '' then
    return NEW;
  end if;

  -- Transactionally persisted minimal event (deduplicated by user + confirmation).
  insert into public.zari_product_registration_events
    (user_id, email, confirmed_at, previous_confirmed_at)
  values
    (stable_user_id, stable_email, new_confirmed, old_confirmed)
  on conflict (user_id, confirmed_at) do nothing;

  -- Best-effort wake-up only. Durability is the outbox row above; pg_net's
  -- UNLOGGED queue is not relied upon for retries.
  perform net.http_post(
    url := 'http://zar-i-szlif-mcp-host:8080/api/registration/mautic',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-mautic-webhook-secret', webhook_secret
    ),
    body := jsonb_build_object(
      'type', TG_OP,
      'schema', 'auth',
      'table', 'users',
      'record', jsonb_build_object(
        'id', stable_user_id,
        'email', stable_email,
        'email_confirmed_at', new_confirmed
      ),
      'old_record', case
        when TG_OP = 'UPDATE' then jsonb_build_object('email_confirmed_at', old_confirmed)
        else null
      end
    )
  );

  return NEW;
end;
$$;


-- Durable consumer primitives (secret-gated). A worker (Product Host or an
-- authorized scheduler) calls these over PostgREST/RPC with the shared secret.
-- Bounded retries: 12 attempts, backoff 1m..6h, then dead-letter ('dead').

create or replace function public.zari_claim_registration_events(
  p_secret text,
  p_limit integer default 10
)
returns table (
  id uuid,
  user_id uuid,
  email text,
  confirmed_at timestamptz,
  previous_confirmed_at timestamptz,
  attempt_count integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_secret text;
begin
  select decrypted_secret into expected_secret
  from vault.decrypted_secrets
  where name = 'zari_product_registration_mautic_bridge_secret'
  limit 1;

  if expected_secret is null or btrim(expected_secret) = '' or p_secret is null
     or not (expected_secret = p_secret) then
    raise exception 'invalid registration claim secret';
  end if;

  return query
  update public.zari_product_registration_events as e
  set status = 'processing',
      attempt_count = e.attempt_count + 1,
      updated_at = now()
  where e.id in (
    select x.id
    from public.zari_product_registration_events as x
    where (
          x.status in ('pending', 'failed')
          or (x.status = 'processing' and x.updated_at < now() - interval '5 minutes')
        )
      and x.next_attempt_at <= now()
      and x.attempt_count < 12
    order by x.created_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 100))
  )
  returning e.id, e.user_id, e.email, e.confirmed_at, e.previous_confirmed_at, e.attempt_count;
end;
$$;

drop function if exists public.zari_complete_registration_event(text, uuid, boolean, text);

create or replace function public.zari_complete_registration_event(
  p_secret text,
  p_id uuid,
  p_success boolean,
  p_error text default null,
  p_retryable boolean default true
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_secret text;
  current_attempts integer;
begin
  select decrypted_secret into expected_secret
  from vault.decrypted_secrets
  where name = 'zari_product_registration_mautic_bridge_secret'
  limit 1;

  if expected_secret is null or btrim(expected_secret) = '' or p_secret is null
     or not (expected_secret = p_secret) then
    raise exception 'invalid registration completion secret';
  end if;

  if p_success then
    update public.zari_product_registration_events
    set status = 'succeeded',
        last_error = null,
        updated_at = now()
    where id = p_id;
    return;
  end if;

  select attempt_count into current_attempts
  from public.zari_product_registration_events
  where id = p_id;

  if coalesce(p_retryable, true) is false then
    update public.zari_product_registration_events
    set status = 'dead',
        last_error = left(coalesce(p_error, 'permanent_failure'), 500),
        updated_at = now()
    where id = p_id;
    return;
  end if;

  update public.zari_product_registration_events
  set status = case when coalesce(current_attempts, 0) >= 12 then 'dead' else 'failed' end,
      last_error = left(coalesce(p_error, 'transient_failure'), 500),
      next_attempt_at = now() + (
        least(360, (1 << least(coalesce(current_attempts, 1) - 1, 8)) * 1) * interval '1 minute'
      ),
      updated_at = now()
  where id = p_id;
end;
$$;

revoke all on function public.zari_claim_registration_events(text, integer) from public;
revoke all on function public.zari_complete_registration_event(text, uuid, boolean, text) from public;
grant execute on function public.zari_claim_registration_events(text, integer) to anon, authenticated, service_role;
grant execute on function public.zari_complete_registration_event(text, uuid, boolean, text, boolean) to anon, authenticated, service_role;
