-- Fixture test for 20261225_team_activities_tasks.sql.
--
-- Run only in a disposable PostgreSQL database after the product-team
-- migration and this POC migration. The Node test creates the minimal Supabase
-- auth shape and roles, applies the migrations, runs this fixture, then rolls
-- both migrations back. Never point it at Product production.

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333'),
  ('44444444-4444-4444-8444-444444444444')
on conflict (id) do nothing;

do $$
declare
  v_team uuid;
  v_invitation uuid;
  v_activity uuid;
  v_foreign_activity uuid;
  v_task uuid;
  v_leader_task uuid;
  v_retry uuid;
  v_count integer;
  v_version integer;
begin
  perform set_config('role', 'authenticated', true);

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_team := public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  perform public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"foreign@example.com"}', true);
  perform public.product_team_bootstrap();
  v_foreign_activity := public.product_team_activity_create('Foreign activity', null);

  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"inactive@example.com"}', true);
  perform public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_invitation := public.product_team_invite('member@example.com');
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  perform public.product_team_accept_invitation(v_invitation);

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_invitation := public.product_team_invite('inactive@example.com');
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"inactive@example.com"}', true);
  perform public.product_team_accept_invitation(v_invitation);

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_activity := public.product_team_activity_create('Night game', 'Synthetic activity');
  if v_activity is null then raise exception 'leader must create a team activity'; end if;
  v_task := public.product_team_task_create(
    v_activity, '22222222-2222-4222-8222-222222222222',
    'Bring a flashlight', null, null, 'team-task-retry-1'
  );
  v_retry := public.product_team_task_create(
    v_activity, '22222222-2222-4222-8222-222222222222',
    'Changed retry payload', null, null, 'team-task-retry-1'
  );
  if v_retry <> v_task then raise exception 'duplicate create must return the first task'; end if;
  select count(*) into v_count from public.product_team_tasks
  where team_id = v_team and created_by = '11111111-1111-4111-8111-111111111111';
  if v_count <> 1 then raise exception 'duplicate create must not insert a second task'; end if;
  begin
    perform public.product_team_task_create(
      v_activity, '22222222-2222-4222-8222-222222222222',
      ' ', null, null, 'invalid-title-1'
    );
    raise exception 'blank task title must be denied';
  exception when check_violation then null;
  end;
  v_leader_task := public.product_team_task_create(
    v_activity, '11111111-1111-4111-8111-111111111111',
    'Leader-only task', null, null, 'leader-task-01'
  );

  begin
    perform public.product_team_task_create(
      v_foreign_activity, '22222222-2222-4222-8222-222222222222',
      'Wrong activity', null, null, 'foreign-activity-1'
    );
    raise exception 'cross-team activity must be denied';
  exception when sqlstate 'P0002' then null;
  end;

  begin
    perform public.product_team_task_create(
      v_activity, '33333333-3333-4333-8333-333333333333',
      'Foreign assignee', null, null, 'foreign-assignee-1'
    );
    raise exception 'foreign-team assignment must be denied';
  exception when sqlstate '22023' then null;
  end;

  -- The migration owner marks a previously active synthetic member inactive.
  perform set_config('role', 'none', true);
  update public.product_team_memberships
  set left_at = now()
  where user_id = '44444444-4444-4444-8444-444444444444' and left_at is null;

  begin
    perform public.product_team_task_create(
      v_activity, '44444444-4444-4444-8444-444444444444',
      'Inactive assignee', null, null, 'inactive-assignee-1'
    );
    raise exception 'inactive-member assignment must be denied';
  exception when sqlstate '22023' then null;
  end;

  -- A plain member can read only assigned tasks and cannot create activities.
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  select count(*) into v_count from public.product_team_activities where id = v_foreign_activity;
  if v_count <> 0 then raise exception 'foreign team must not read the activity'; end if;
  select count(*) into v_count from public.product_team_activities where id = v_activity;
  if v_count <> 1 then raise exception 'same-team member must read the activity'; end if;
  select count(*) into v_count from public.product_team_tasks where id = v_task;
  if v_count <> 1 then raise exception 'assignee must read the task'; end if;
  select count(*) into v_count from public.product_team_tasks where id = v_leader_task;
  if v_count <> 0 then raise exception 'member must not read an unassigned team task'; end if;
  begin
    perform public.product_team_activity_create('Member activity', null);
    raise exception 'member must not create activities';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.product_team_task_create(
      v_activity, '22222222-2222-4222-8222-222222222222',
      'Member-created task', null, null, 'member-task-01'
    );
    raise exception 'member must not create team tasks';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.product_team_task_mutate(v_leader_task, 1, 'update', 'done');
    raise exception 'member must not update another task';
  exception when sqlstate 'P0002' then null;
  end;

  perform public.product_team_task_mutate(v_task, 1, 'update', 'in_progress');
  select version into v_version from public.product_team_tasks where id = v_task;
  if v_version <> 2 then raise exception 'status update must increment version'; end if;
  begin
    perform public.product_team_task_mutate(v_task, 1, 'complete', null);
    raise exception 'stale version must be rejected';
  exception when sqlstate '40001' then null;
  end;
  perform public.product_team_task_mutate(v_task, 2, 'complete', null);
  select version into v_version from public.product_team_tasks where id = v_task;
  if v_version <> 3 then raise exception 'complete must increment version'; end if;
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  perform public.product_team_task_mutate(v_task, 3, 'archive', null);
  select version into v_version from public.product_team_tasks
  where id = v_task and status = 'archived' and archived_at is not null;
  if v_version <> 4 then raise exception 'leader archive must preserve the version contract'; end if;

  -- A foreign team gets the same empty RLS result as a missing task.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"foreign@example.com"}', true);
  select count(*) into v_count from public.product_team_tasks where id = v_task;
  if v_count <> 0 then raise exception 'foreign team must not read the task'; end if;
  begin
    perform public.product_team_task_mutate(v_task, 4, 'archive', null);
    raise exception 'foreign team must not mutate the task';
  exception when sqlstate 'P0002' then null;
  end;

  -- Direct DML stays denied even when the caller can read an assigned task.
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  begin
    update public.product_team_tasks set title = 'direct write' where id = v_task;
    raise exception 'authenticated must not update tasks directly';
  exception when insufficient_privilege then null;
  end;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', '{}', true);
  begin
    perform public.product_team_activity_create('Unauthenticated activity', null);
    raise exception 'missing caller identity must be rejected';
  exception when insufficient_privilege then null;
  end;

  perform set_config('role', 'anon', true);
  begin
    perform public.product_team_activity_create('Anonymous activity', null);
    raise exception 'anon must not call activity RPC';
  exception when insufficient_privilege then null;
  end;
end $$;

select 'PRODUCT_TEAM_ACTIVITIES_TASKS_TEST_PASS' as result;
