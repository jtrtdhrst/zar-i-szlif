-- Żar i Szlif — personal tasks for the hosted product MCP (ZARI-647).
--
-- Additive and forward-only:
--   * public.personal_tasks        one owner-scoped row per task; no delete grant
--   * public.personal_task_events  immutable audit trail written by trigger
--   * RLS: a caller only sees and mutates rows whose owner_id is auth.uid()
--
-- A migration is not a license for producer-side live database writes: this
-- file is shipped in the repository and applied by the operator/controller with
-- psql against the target Supabase database. Agents never run it.
--
-- Rollback: 20261220_personal_tasks_rollback.sql

create table if not exists public.personal_tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null,
  description text,
  status text not null default 'open',
  due_at timestamptz,
  version integer not null default 1,
  idempotency_key text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint personal_tasks_title_bounded check (char_length(btrim(title)) between 1 and 200),
  constraint personal_tasks_description_bounded check (description is null or char_length(description) <= 4000),
  constraint personal_tasks_status_valid check (status in ('open', 'in_progress', 'done', 'archived')),
  constraint personal_tasks_version_positive check (version > 0),
  constraint personal_tasks_idempotency_key_bounded check (
    idempotency_key is null or char_length(idempotency_key) between 8 and 128
  ),
  constraint personal_tasks_archive_consistent check ((status = 'archived') = (archived_at is not null)),
  constraint personal_tasks_owner_idempotency_unique unique (owner_id, idempotency_key)
);

create index if not exists personal_tasks_owner_updated_idx
  on public.personal_tasks (owner_id, updated_at desc, id);
create index if not exists personal_tasks_owner_status_idx
  on public.personal_tasks (owner_id, status, updated_at desc, id);

create table if not exists public.personal_task_events (
  id bigint generated always as identity primary key,
  task_id uuid not null references public.personal_tasks (id) on delete cascade,
  owner_id uuid not null,
  actor_id uuid not null,
  action text not null,
  from_version integer,
  to_version integer not null,
  occurred_at timestamptz not null default now(),
  constraint personal_task_events_action_valid check (action in ('create', 'update', 'archive', 'reopen'))
);

create index if not exists personal_task_events_task_idx
  on public.personal_task_events (task_id, id);

-- RLS ---------------------------------------------------------------------
-- personal_tasks is forced so even a table owner cannot bypass the policies.
-- personal_task_events is not forced: the SECURITY DEFINER audit trigger is
-- the only writer and it runs as the table owner. Callers may only read their
-- own audit rows.

alter table public.personal_tasks enable row level security;
alter table public.personal_tasks force row level security;
alter table public.personal_task_events enable row level security;

drop policy if exists personal_tasks_select_own on public.personal_tasks;
create policy personal_tasks_select_own on public.personal_tasks
  for select to authenticated using (owner_id = auth.uid());

drop policy if exists personal_tasks_insert_own on public.personal_tasks;
create policy personal_tasks_insert_own on public.personal_tasks
  for insert to authenticated with check (owner_id = auth.uid());

drop policy if exists personal_tasks_update_own on public.personal_tasks;
create policy personal_tasks_update_own on public.personal_tasks
  for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- No delete policy on purpose: archive is the only removal and history stays.

drop policy if exists personal_task_events_select_own on public.personal_task_events;
create policy personal_task_events_select_own on public.personal_task_events
  for select to authenticated using (owner_id = auth.uid());

-- Table grants ------------------------------------------------------------
-- Explicit so anon can never reach either table and authenticated can never
-- delete. Supabase default privileges otherwise grant more than this.

revoke all on table public.personal_tasks from anon;
revoke all on table public.personal_tasks from authenticated;
grant select, insert, update on table public.personal_tasks to authenticated;

revoke all on table public.personal_task_events from anon;
revoke all on table public.personal_task_events from authenticated;
grant select on table public.personal_task_events to authenticated;

-- Triggers ----------------------------------------------------------------
-- Versioning is invoker-side: it only rewrites the row the caller is already
-- allowed to update.

create or replace function public.personal_tasks_touch() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.owner_id is distinct from old.owner_id then
    raise exception 'personal task owner_id is immutable';
  end if;
  if new.idempotency_key is distinct from old.idempotency_key then
    raise exception 'personal task idempotency_key is immutable';
  end if;
  new.version := old.version + 1;
  new.created_at := old.created_at;
  new.updated_at := now();
  if new.status = 'archived' and old.status <> 'archived' then
    new.archived_at := now();
  elsif new.status <> 'archived' then
    new.archived_at := null;
  else
    new.archived_at := old.archived_at;
  end if;
  return new;
end $$;

drop trigger if exists personal_tasks_touch on public.personal_tasks;
create trigger personal_tasks_touch before update on public.personal_tasks
for each row execute function public.personal_tasks_touch();

-- Audit is definer-side: callers have no insert grant on the events table, so
-- the trail cannot be forged or skipped by the client.

create or replace function public.personal_tasks_audit() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_action text;
  v_actor uuid := coalesce(auth.uid(), new.owner_id);
begin
  if tg_op = 'INSERT' then
    v_action := 'create';
  elsif new.status = 'archived' and old.status <> 'archived' then
    v_action := 'archive';
  elsif old.status = 'archived' and new.status <> 'archived' then
    v_action := 'reopen';
  else
    v_action := 'update';
  end if;

  insert into public.personal_task_events
    (task_id, owner_id, actor_id, action, from_version, to_version)
  values
    (new.id, new.owner_id, v_actor, v_action,
     case when tg_op = 'INSERT' then null else old.version end, new.version);
  return null;
end $$;

drop trigger if exists personal_tasks_audit on public.personal_tasks;
create trigger personal_tasks_audit after insert or update on public.personal_tasks
for each row execute function public.personal_tasks_audit();

-- Trigger functions are not an RPC surface.
revoke all on function public.personal_tasks_touch() from public;
revoke all on function public.personal_tasks_audit() from public;
