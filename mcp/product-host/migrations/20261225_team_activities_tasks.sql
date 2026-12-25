-- Żar i Szlif — isolated team activity / assigned-task POC (ZARI-794).
--
-- This is a separate POC model. It does not change owner-only personal_tasks.
-- Activities receive stable UUIDs here because the Product Host has no
-- server-backed activity table to reference. Apply only to the dedicated TEST
-- service after the product-team migrations; never apply to production.
--
-- Writes use caller-derived SECURITY DEFINER RPCs. Authenticated users have
-- SELECT only, scoped by RLS to their active team and task assignment/lead role.
-- PostgREST still receives the caller's token; there is no service-role path.
--
-- Rollback: 20261225_team_activities_tasks_rollback.sql
-- Fixture test: 20261225_team_activities_tasks_test.sql

begin;

create table if not exists public.product_team_activities (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.product_teams (id) on delete restrict,
  created_by uuid not null references auth.users (id) on delete restrict,
  title text not null,
  description text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint product_team_activities_title_bounded
    check (char_length(btrim(title)) between 1 and 200),
  constraint product_team_activities_description_bounded
    check (description is null or char_length(description) <= 4000),
  constraint product_team_activities_team_id_id_unique unique (team_id, id)
);

create index if not exists product_team_activities_team_created_idx
  on public.product_team_activities (team_id, created_at desc, id);

create table if not exists public.product_team_tasks (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.product_teams (id) on delete restrict,
  activity_id uuid not null,
  assignee_id uuid not null references auth.users (id) on delete restrict,
  created_by uuid not null references auth.users (id) on delete restrict,
  title text not null,
  description text,
  status text not null default 'open',
  due_at timestamptz,
  version integer not null default 1,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  constraint product_team_tasks_activity_same_team
    foreign key (team_id, activity_id)
    references public.product_team_activities (team_id, id) on delete restrict,
  constraint product_team_tasks_title_bounded
    check (char_length(btrim(title)) between 1 and 200),
  constraint product_team_tasks_description_bounded
    check (description is null or char_length(description) <= 4000),
  constraint product_team_tasks_status_valid
    check (status in ('open', 'in_progress', 'done', 'archived')),
  constraint product_team_tasks_version_positive check (version >= 1),
  constraint product_team_tasks_idempotency_key_valid
    check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  constraint product_team_tasks_archive_consistent
    check ((status = 'archived') = (archived_at is not null)),
  constraint product_team_tasks_team_id_id_unique unique (team_id, id)
);

create unique index if not exists product_team_tasks_idempotency_unique
  on public.product_team_tasks (team_id, created_by, idempotency_key);
create index if not exists product_team_tasks_team_updated_idx
  on public.product_team_tasks (team_id, updated_at desc, id);
create index if not exists product_team_tasks_assignee_updated_idx
  on public.product_team_tasks (team_id, assignee_id, updated_at desc, id);

alter table public.product_team_activities enable row level security;
alter table public.product_team_tasks enable row level security;

drop policy if exists product_team_activities_select_own_team on public.product_team_activities;
create policy product_team_activities_select_own_team on public.product_team_activities
  for select to authenticated
  using (team_id = public.product_current_team_id());

drop policy if exists product_team_tasks_select_visible on public.product_team_tasks;
create policy product_team_tasks_select_visible on public.product_team_tasks
  for select to authenticated
  using (
    team_id = public.product_current_team_id()
    and (public.product_is_team_leader() or assignee_id = auth.uid())
  );

revoke all on table public.product_team_activities from anon, authenticated;
revoke all on table public.product_team_tasks from anon, authenticated;
grant select on table public.product_team_activities to authenticated;
grant select on table public.product_team_tasks to authenticated;

create or replace function public.product_team_activity_create(
  p_title text,
  p_description text default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_team uuid;
  v_id uuid;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select m.team_id into v_team
  from public.product_team_memberships m
  join public.product_teams t on t.id = m.team_id
  where m.user_id = v_user and m.role = 'druzynowy'
    and m.left_at is null and t.retired_at is null
  for update of m;

  if v_team is null then
    raise exception 'only an active team leader may create activities' using errcode = '42501';
  end if;

  insert into public.product_team_activities (team_id, created_by, title, description)
  values (v_team, v_user, p_title, p_description)
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.product_team_task_create(
  p_activity_id uuid,
  p_assignee_id uuid,
  p_title text,
  p_description text default null,
  p_due_at timestamptz default null,
  p_idempotency_key text default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_team uuid;
  v_id uuid;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_activity_id is null or p_assignee_id is null then
    raise exception 'activity and assignee are required' using errcode = '22023';
  end if;
  if p_idempotency_key is null
     or p_idempotency_key !~ '^[A-Za-z0-9._:-]{8,128}$' then
    raise exception 'a valid idempotency key is required' using errcode = '22023';
  end if;

  select m.team_id into v_team
  from public.product_team_memberships m
  join public.product_teams t on t.id = m.team_id
  where m.user_id = v_user and m.role = 'druzynowy'
    and m.left_at is null and t.retired_at is null
  for update of m;

  if v_team is null then
    raise exception 'only an active team leader may assign tasks' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.product_team_activities a
    where a.id = p_activity_id and a.team_id = v_team
  ) then
    raise exception 'team activity not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.product_team_memberships m
  where m.team_id = v_team and m.user_id = p_assignee_id and m.left_at is null
  for update;
  if not found then
    raise exception 'assignee must be an active member of the team' using errcode = '22023';
  end if;

  insert into public.product_team_tasks (
    team_id, activity_id, assignee_id, created_by, title, description, due_at, idempotency_key
  )
  values (
    v_team, p_activity_id, p_assignee_id, v_user, p_title, p_description, p_due_at, p_idempotency_key
  )
  on conflict (team_id, created_by, idempotency_key) do nothing
  returning id into v_id;

  if v_id is null then
    select t.id into v_id
    from public.product_team_tasks t
    where t.team_id = v_team and t.created_by = v_user
      and t.idempotency_key = p_idempotency_key;
  end if;
  return v_id;
end $$;

create or replace function public.product_team_task_mutate(
  p_task_id uuid,
  p_expected_version integer,
  p_action text,
  p_status text default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_task public.product_team_tasks%rowtype;
  v_id uuid;
  v_next_status text;
  v_archived_at timestamptz;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_expected_version is null or p_expected_version < 1 then
    raise exception 'expected version must be positive' using errcode = '22023';
  end if;

  select t.* into v_task
  from public.product_team_tasks t
  where t.id = p_task_id
    and t.team_id = public.product_current_team_id()
    and (public.product_is_team_leader() or t.assignee_id = v_user)
  for update;
  if not found then
    raise exception 'team task not found' using errcode = 'P0002';
  end if;
  if v_task.version <> p_expected_version then
    raise exception 'team task version conflict' using errcode = '40001';
  end if;
  if v_task.status = 'archived' then
    raise exception 'archived team tasks cannot be changed' using errcode = '22023';
  end if;

  if p_action = 'update' then
    if v_task.assignee_id <> v_user then
      raise exception 'only the assignee may update task status' using errcode = '42501';
    end if;
    if p_status is null or p_status not in ('open', 'in_progress', 'done') then
      raise exception 'task status is invalid' using errcode = '22023';
    end if;
    v_next_status := p_status;
    v_archived_at := null;
  elsif p_action = 'complete' then
    if v_task.assignee_id <> v_user then
      raise exception 'only the assignee may complete the task' using errcode = '42501';
    end if;
    if p_status is not null then
      raise exception 'complete does not accept a status' using errcode = '22023';
    end if;
    v_next_status := 'done';
    v_archived_at := null;
  elsif p_action = 'archive' then
    if p_status is not null then
      raise exception 'archive does not accept a status' using errcode = '22023';
    end if;
    v_next_status := 'archived';
    v_archived_at := now();
  else
    raise exception 'task action is invalid' using errcode = '22023';
  end if;

  update public.product_team_tasks
  set status = v_next_status,
      version = version + 1,
      updated_at = now(),
      archived_at = v_archived_at
  where id = v_task.id
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.product_team_activity_create(text, text)
  from public, anon, authenticated;
revoke all on function public.product_team_task_create(uuid, uuid, text, text, timestamptz, text)
  from public, anon, authenticated;
revoke all on function public.product_team_task_mutate(uuid, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.product_team_activity_create(text, text) to authenticated;
grant execute on function public.product_team_task_create(uuid, uuid, text, text, timestamptz, text)
  to authenticated;
grant execute on function public.product_team_task_mutate(uuid, integer, text, text) to authenticated;

commit;
