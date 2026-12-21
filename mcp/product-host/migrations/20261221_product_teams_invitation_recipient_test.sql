-- Fixture test for 20261221_product_teams_invitation_recipient.sql.
--
-- Runs against a disposable PostgreSQL database that already has the Supabase
-- shape the migration assumes: schema auth with auth.users(id), auth.uid() and
-- auth.jwt() reading request.jwt.claims, and the anon/authenticated roles.
-- 20261221_product_teams.sql and then the recipient migration must already be
-- applied; the Node test (test/team-invitation-recipient-migration.test.ts)
-- builds that fixture, applies each file and runs this one with
--   psql "$URL" -X -v ON_ERROR_STOP=1 -f 20261221_product_teams_invitation_recipient_test.sql
-- Never point it at the live database.
--
-- Every check raises on failure; the last line prints the pass marker.

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333'),
  ('44444444-4444-4444-8444-444444444444'),
  ('55555555-5555-4555-8555-555555555555')
on conflict do nothing;

-- 1. Two inviting teams, three recipients, four invitations ------------------

do $$
declare
  v_a uuid;
  v_b uuid;
begin
  perform set_config('role', 'authenticated', true);

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_a := public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  v_b := public.product_team_bootstrap();
  if v_a = v_b then raise exception 'the two inviting users must lead different teams'; end if;

  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  perform public.product_team_bootstrap();
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"fourth@example.com"}', true);
  perform public.product_team_bootstrap();
  perform set_config('request.jwt.claims',
    '{"sub":"55555555-5555-4555-8555-555555555555","email":"fifth@example.com"}', true);
  perform public.product_team_bootstrap();

  -- Each leader invites the same two recipients to their own team.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  perform public.product_team_invite('third@example.com');
  perform public.product_team_invite('fourth@example.com');

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  perform public.product_team_invite('third@example.com');
  perform public.product_team_invite('fourth@example.com');
end $$;

-- 2. Visibility matrix: recipient, other recipient, unrelated, leaders ------

do $$
declare
  v_a uuid;
  v_b uuid;
  v_n int;
begin
  perform set_config('role', 'authenticated', true);

  -- The recipient discovers both invitations addressed to them, in two teams.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  select count(*) into v_n from public.product_team_invitations;
  if v_n <> 2 then
    raise exception 'the recipient must see exactly their two invitations, got %', v_n;
  end if;
  if exists (select 1 from public.product_team_invitations
             where invitee_id <> '33333333-3333-4333-8333-333333333333') then
    raise exception 'the recipient must not see another person''s invitation';
  end if;
  select count(distinct team_id) into v_n from public.product_team_invitations;
  if v_n <> 2 then
    raise exception 'the recipient must see invitations from both teams, got %', v_n;
  end if;

  -- The other recipient sees only their own two.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"fourth@example.com"}', true);
  select count(*) into v_n from public.product_team_invitations;
  if v_n <> 2 then
    raise exception 'the second recipient must see exactly their two invitations, got %', v_n;
  end if;
  if exists (select 1 from public.product_team_invitations
             where invitee_id <> '44444444-4444-4444-8444-444444444444') then
    raise exception 'the second recipient must not see another person''s invitation';
  end if;

  -- An account nobody invited sees nothing.
  perform set_config('request.jwt.claims',
    '{"sub":"55555555-5555-4555-8555-555555555555","email":"fifth@example.com"}', true);
  select count(*) into v_n from public.product_team_invitations;
  if v_n <> 0 then
    raise exception 'an unrelated user must see no invitations, got %', v_n;
  end if;

  -- The existing leader policy still reads its own team only.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_a := public.product_current_team_id();
  select count(*) into v_n from public.product_team_invitations;
  if v_n <> 2 then
    raise exception 'the druzynowy must see the two team invitations, got %', v_n;
  end if;
  if exists (select 1 from public.product_team_invitations where team_id <> v_a) then
    raise exception 'the druzynowy must not see another team''s invitations';
  end if;

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  v_b := public.product_current_team_id();
  select count(*) into v_n from public.product_team_invitations;
  if v_n <> 2 then
    raise exception 'the second druzynowy must see the two team invitations, got %', v_n;
  end if;
  if exists (select 1 from public.product_team_invitations where team_id <> v_b) then
    raise exception 'the second druzynowy must not see another team''s invitations';
  end if;
end $$;

-- 3. Expired invitation: still visible to its recipient, not acceptable ------

do $$
declare
  v_inv uuid;
begin
  execute 'reset role';
  update public.product_team_invitations i
     set created_at = now() - interval '2 days',
         expires_at = now() - interval '1 minute'
   where i.invitee_id = '33333333-3333-4333-8333-333333333333'
     and i.accepted_at is null
     and i.team_id = (select m.team_id from public.product_team_memberships m
                      where m.user_id = '22222222-2222-4222-8222-222222222222'
                        and m.left_at is null)
  returning i.id into v_inv;
  if v_inv is null then raise exception 'expected the team-B invitation of the recipient'; end if;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  if (select count(*) from public.product_team_invitations) <> 2 then
    raise exception 'an expired invitation must stay visible to its recipient';
  end if;
  begin
    perform public.product_team_accept_invitation(v_inv);
    raise exception 'an expired invitation must not be acceptable';
  exception when sqlstate '22023' then null;
  end;

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  if (select count(*) from public.product_team_invitations) <> 2 then
    raise exception 'the druzynowy must still see the expired invitation';
  end if;
end $$;

-- 4. Accepted invitation: join, idempotent retry, reuse denial, invariants ---

do $$
declare
  v_a uuid;
  v_b uuid;
  v_inv_a uuid;
  v_inv_b uuid;
  v_team uuid;
begin
  execute 'reset role';
  select m.team_id into v_a from public.product_team_memberships m
   where m.user_id = '11111111-1111-4111-8111-111111111111' and m.left_at is null;
  select m.team_id into v_b from public.product_team_memberships m
   where m.user_id = '22222222-2222-4222-8222-222222222222' and m.left_at is null;

  select i.id into v_inv_a from public.product_team_invitations i
   where i.invitee_id = '44444444-4444-4444-8444-444444444444'
     and i.team_id = v_a and i.accepted_at is null;
  select i.id into v_inv_b from public.product_team_invitations i
   where i.invitee_id = '44444444-4444-4444-8444-444444444444'
     and i.team_id = v_b and i.accepted_at is null;
  if v_inv_a is null or v_inv_b is null then
    raise exception 'expected the two invitations of the second recipient';
  end if;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"fourth@example.com"}', true);

  -- Accepting moves the recipient; the retry is idempotent.
  v_team := public.product_team_accept_invitation(v_inv_a);
  if v_team <> v_a then raise exception 'the recipient must join team A, got %', v_team; end if;
  if v_team <> public.product_current_team_id() then
    raise exception 'the accepted team must become current';
  end if;
  if public.product_team_accept_invitation(v_inv_a) <> v_a then
    raise exception 'accept retry must be idempotent';
  end if;

  -- A second acceptance moves the plain member again.
  if public.product_team_accept_invitation(v_inv_b) <> v_b then
    raise exception 'the recipient must move to team B';
  end if;

  -- A used invitation for a team already left is refused.
  begin
    perform public.product_team_accept_invitation(v_inv_a);
    raise exception 'an already used invitation must be rejected';
  exception when sqlstate '22023' then null;
  end;

  -- The first recipient joins team A and leaves their solo team.
  execute 'reset role';
  select i.id into v_inv_a from public.product_team_invitations i
   where i.invitee_id = '33333333-3333-4333-8333-333333333333'
     and i.team_id = v_a and i.accepted_at is null;
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  if public.product_team_accept_invitation(v_inv_a) <> v_a then
    raise exception 'the first recipient must join team A';
  end if;

  -- Existing invariants survive the widened read policy.
  execute 'reset role';
  if exists (
    select 1 from public.product_team_memberships m
    where m.left_at is null
    group by m.team_id
    having count(*) filter (where m.role = 'druzynowy') <> 1
  ) then
    raise exception 'every active team must keep exactly one druzynowy';
  end if;
  if (select count(distinct team_id) from public.product_team_memberships where left_at is null) <> 3 then
    raise exception 'exactly the three joined teams must stay active';
  end if;
  if (select count(*) from public.product_teams where retired_at is not null) <> 2 then
    raise exception 'the two left solo teams must be retired';
  end if;
end $$;

-- 5. Policy readback: leader policy unchanged, only select access added ------

do $$
declare
  v_leader text;
  v_invitee text;
  v_n int;
begin
  select count(*) into v_n from pg_policies
   where schemaname = 'public' and tablename = 'product_team_invitations';
  if v_n <> 2 then
    raise exception 'expected exactly the leader and invitee policies, found %', v_n;
  end if;

  select pg_get_expr(polqual, polrelid) into v_leader from pg_policy
   where polrelid = 'public.product_team_invitations'::regclass
     and polname = 'product_team_invitations_select_leader';
  if v_leader is null
     or position('product_current_team_id' in v_leader) = 0
     or position('product_is_team_leader' in v_leader) = 0 then
    raise exception 'the leader policy must be unchanged, got %', v_leader;
  end if;

  select pg_get_expr(polqual, polrelid) into v_invitee from pg_policy
   where polrelid = 'public.product_team_invitations'::regclass
     and polname = 'product_team_invitations_select_invitee';
  if v_invitee is null
     or position('invitee_id' in v_invitee) = 0
     or position('auth.uid()' in v_invitee) = 0 then
    raise exception 'the invitee policy must compare invitee_id with auth.uid(), got %', v_invitee;
  end if;

  if not has_table_privilege('authenticated', 'public.product_team_invitations', 'SELECT') then
    raise exception 'authenticated must keep select access';
  end if;
  if has_table_privilege('authenticated', 'public.product_team_invitations', 'INSERT')
     or has_table_privilege('authenticated', 'public.product_team_invitations', 'UPDATE')
     or has_table_privilege('authenticated', 'public.product_team_invitations', 'DELETE') then
    raise exception 'authenticated must stay select-only on invitations';
  end if;
  if has_table_privilege('anon', 'public.product_team_invitations', 'SELECT') then
    raise exception 'anon must not read invitations';
  end if;
end $$;

-- 6. No writes for authenticated, nothing for anon --------------------------

do $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);

  begin
    update public.product_team_invitations set revoked_at = now();
    raise exception 'authenticated must not update invitations';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.product_team_invitations (team_id, invitee_id, invited_by)
    values ((select team_id from public.product_team_memberships
             where user_id = '33333333-3333-4333-8333-333333333333' and left_at is null),
            '55555555-5555-4555-8555-555555555555',
            '33333333-3333-4333-8333-333333333333');
    raise exception 'authenticated must not insert invitations';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from public.product_team_invitations;
    raise exception 'authenticated must not delete invitations';
  exception when insufficient_privilege then null;
  end;

  perform set_config('role', 'anon', true);
  begin
    perform count(*) from public.product_team_invitations;
    raise exception 'anon must not read invitations';
  exception when insufficient_privilege then null;
  end;
end $$;

select 'PRODUCT_TEAMS_INVITATION_RECIPIENT_TEST_PASS' as result;
