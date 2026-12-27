-- Historical schema for the optional per-user Google Calendar integration.
-- Legacy task-list and write-kind fields remain for data preservation; current
-- application code does not use them.
--
-- Additive and forward-only:
--   * public.google_integrations        one encrypted OAuth connection per user
--   * public.google_integration_writes  idempotency ledger for outbound creates
--   * RLS: only owner_id = auth.uid() can read or mutate a row
--   * AES-256-GCM ciphertext is written by the service; this database stores no
--     plaintext access/refresh token and no Google client secret.
--
-- A migration is not a license for producer-side live database writes: this
-- file is shipped in the repository and applied by the operator/controller with
-- psql against the target Supabase database. Agents never run it.
--
-- Rollback: 20261224_google_integrations_rollback.sql

create table if not exists public.google_integrations (
  owner_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  google_sub text not null,
  google_email text,
  token_ciphertext text not null,
  token_expires_at timestamptz not null,
  scopes text not null,
  status text not null default 'connected',
  time_zone text not null default 'Europe/Warsaw',
  calendar_id text,
  tasklist_id text,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint google_integrations_sub_bounded check (char_length(btrim(google_sub)) between 1 and 255),
  constraint google_integrations_email_bounded check (google_email is null or char_length(google_email) <= 320),
  constraint google_integrations_token_ciphertext_bounded check (char_length(token_ciphertext) between 32 and 20000),
  constraint google_integrations_scopes_bounded check (char_length(btrim(scopes)) between 1 and 1000),
  constraint google_integrations_status_valid check (status in ('connected', 'needs_reconnect')),
  constraint google_integrations_time_zone_bounded check (char_length(btrim(time_zone)) between 1 and 64),
  constraint google_integrations_calendar_id_bounded check (calendar_id is null or char_length(calendar_id) between 1 and 255),
  constraint google_integrations_tasklist_id_bounded check (tasklist_id is null or char_length(tasklist_id) between 1 and 255)
);

create table if not exists public.google_integration_writes (
  owner_id uuid not null default auth.uid() references public.google_integrations (owner_id) on delete cascade,
  kind text not null,
  idempotency_key text not null,
  request_hash text not null,
  state text not null default 'pending',
  provider_id text,
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, kind, idempotency_key),
  constraint google_integration_writes_kind_valid check (kind in ('calendar_event', 'task')),
  constraint google_integration_writes_key_bounded check (char_length(idempotency_key) between 8 and 128),
  constraint google_integration_writes_hash_valid check (request_hash ~ '^[0-9a-f]{64}$'),
  constraint google_integration_writes_state_valid check (state in ('pending', 'completed')),
  constraint google_integration_writes_completed_consistent check (
    (state = 'completed') = (provider_id is not null and result is not null)
  )
);

create index if not exists google_integrations_updated_idx
  on public.google_integrations (updated_at desc);

-- RLS ---------------------------------------------------------------------
-- Forced so even a table owner cannot bypass the owner policies.

alter table public.google_integrations enable row level security;
alter table public.google_integrations force row level security;

drop policy if exists google_integrations_owner_all on public.google_integrations;
create policy google_integrations_owner_all on public.google_integrations
  for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

alter table public.google_integration_writes enable row level security;
alter table public.google_integration_writes force row level security;

drop policy if exists google_integration_writes_owner_all on public.google_integration_writes;
create policy google_integration_writes_owner_all on public.google_integration_writes
  for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

-- Table grants ------------------------------------------------------------
-- Explicit so anon can never reach either table. The owner deletes an
-- integration only through the authenticated disconnect/cleanup path; writes
-- cascade with the integration row.

revoke all on table public.google_integrations from anon;
revoke all on table public.google_integrations from authenticated;
grant select, insert, update, delete on table public.google_integrations to authenticated;

revoke all on table public.google_integration_writes from anon;
revoke all on table public.google_integration_writes from authenticated;
grant select, insert, update, delete on table public.google_integration_writes to authenticated;

-- Triggers ----------------------------------------------------------------

create or replace function public.google_integrations_touch() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.owner_id is distinct from old.owner_id then
    raise exception 'google integration owner_id is immutable';
  end if;
  new.connected_at := old.connected_at;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists google_integrations_touch on public.google_integrations;
create trigger google_integrations_touch before update on public.google_integrations
for each row execute function public.google_integrations_touch();

create or replace function public.google_integration_writes_touch() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.owner_id is distinct from old.owner_id
     or new.kind is distinct from old.kind
     or new.idempotency_key is distinct from old.idempotency_key
     or new.request_hash is distinct from old.request_hash then
    raise exception 'google write identity fields are immutable';
  end if;
  if old.state = 'completed' and new.state <> 'completed' then
    raise exception 'completed google write cannot return to pending';
  end if;
  new.created_at := old.created_at;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists google_integration_writes_touch on public.google_integration_writes;
create trigger google_integration_writes_touch before update on public.google_integration_writes
for each row execute function public.google_integration_writes_touch();

-- Trigger functions are not an RPC surface.
revoke all on function public.google_integrations_touch() from public;
revoke all on function public.google_integration_writes_touch() from public;
