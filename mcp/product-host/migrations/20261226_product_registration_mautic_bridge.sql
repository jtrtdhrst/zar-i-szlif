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
