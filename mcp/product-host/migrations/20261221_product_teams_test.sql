-- Fixture test for 20261221_product_teams.sql.
--
-- Runs against a disposable PostgreSQL database that already has the Supabase
-- shape the migration assumes: schema auth with auth.users(id), auth.uid() and
-- auth.jwt() reading request.jwt.claims, and the anon/authenticated roles. The
-- Node test (test/team-membership-migration.test.ts) creates that fixture,
-- applies the forward migration, then runs this file with
--   psql "$URL" -X -v ON_ERROR_STOP=1 -f 20261221_product_teams_test.sql
-- and finally applies the rollback. Never point it at the live database.
--
-- Every check raises on failure; the last line prints the pass marker.

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333'),
  ('44444444-4444-4444-8444-444444444444')
on conflict do nothing;

-- 1. Bootstrap, idempotency, leader cardinality, direct-write denial ---------

do $$
declare
  v_a uuid;
  v_a2 uuid;
  v_members int;
  v_leaders int;
begin
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":" Leader@Example.COM "}', true);
  perform set_config('role', 'authenticated', true);

  v_a := public.product_team_bootstrap();
  v_a2 := public.product_team_bootstrap();
  if v_a is null then raise exception 'bootstrap returned no team'; end if;
  if v_a <> v_a2 then raise exception 'bootstrap is not idempotent: % vs %', v_a, v_a2; end if;

  select count(*) filter (where role = 'druzynowy'), count(*)
    into v_leaders, v_members
  from public.product_team_memberships where team_id = v_a and left_at is null;
  if v_members <> 1 or v_leaders <> 1 then
    raise exception 'new team must have one member and one drużynowy, got %, %', v_members, v_leaders;
  end if;

  -- The normalized email mirror is not reachable through the API.
  begin
    perform count(*) from public.product_user_profiles;
    raise exception 'email mirror must not be readable by authenticated';
  exception when insufficient_privilege then null;
  end;

  -- Membership writes are functions only.
  begin
    insert into public.product_team_memberships (team_id, user_id)
    values (v_a, '99999999-9999-4999-8999-999999999999');
    raise exception 'authenticated must not insert memberships';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.product_team_memberships set role = 'druzynowy';
    raise exception 'authenticated must not update memberships';
  exception when insufficient_privilege then null;
  end;
end $$;

-- 2. Normalized email collision, isolation between bootstrapped users ------

do $$
declare
  v_b uuid;
  v_c uuid;
begin
  perform set_config('role', 'authenticated', true);

  -- u2 cannot reuse u1's address in another case/whitespace form.
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"LEADER@example.com"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'normalized email collision must be rejected';
  exception when unique_violation then null;
  end;

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  v_b := public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  v_c := public.product_team_bootstrap();

  if v_b = v_c then raise exception 'distinct users must not share a team'; end if;

  -- A JWT without an email claim cannot provision or refresh the mirror.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'a JWT without an email claim must be rejected';
  exception when sqlstate '22023' then null;
  end;
end $$;

-- 3. Invite by normalized email, join, retry idempotency, cross-team denial -

do $$
declare
  v_a uuid;
  v_d uuid;
  v_inv1 uuid;
  v_inv2 uuid;
  v_join uuid;
  v_join2 uuid;
  v_members int;
  v_leaders int;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_a := public.product_current_team_id();

  -- Unknown account: no invitation is created for an email nobody registered.
  begin
    perform public.product_team_invite('invitee@example.com');
    raise exception 'inviting an unknown account must fail';
  exception when sqlstate '22023' then null;
  end;

  -- u4 registers (own personal team) so the address resolves.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  v_d := public.product_team_bootstrap();

  -- u1 invites u4; a retry returns the same pending invitation.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_inv1 := public.product_team_invite('  Invitee@Example.com ');
  v_inv2 := public.product_team_invite('invitee@example.com');
  if v_inv1 is null or v_inv1 <> v_inv2 then
    raise exception 'invite retry must return the pending invitation: % vs %', v_inv1, v_inv2;
  end if;

  -- A member of another team cannot accept an invitation addressed to u4.
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  begin
    perform public.product_team_accept_invitation(v_inv1);
    raise exception 'a foreign invitation must not be acceptable';
  exception when sqlstate 'P0002' then null;
  end;

  -- u4 accepts twice: same team, one membership.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  v_join := public.product_team_accept_invitation(v_inv1);
  v_join2 := public.product_team_accept_invitation(v_inv1);
  if v_join <> v_a or v_join2 <> v_a then
    raise exception 'accept must be idempotent for the inviting team: %, % vs %', v_join, v_join2, v_a;
  end if;

  select count(*) filter (where role = 'druzynowy'), count(*)
    into v_leaders, v_members
  from public.product_team_memberships where team_id = v_a and left_at is null;
  if v_members <> 2 or v_leaders <> 1 then
    raise exception 'team must have two members and one drużynowy, got %, %', v_members, v_leaders;
  end if;

  -- Invitations are visible to the drużynowy only.
  if (select count(*) from public.product_team_invitations) <> 0 then
    raise exception 'a member must not read team invitations';
  end if;
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  if (select count(*) from public.product_team_invitations) <> 1 then
    raise exception 'the drużynowy must read the team invitations';
  end if;

  -- Cross-team read denial: u2 sees exactly their own team and memberships.
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"member@example.com"}', true);
  if (select count(*) from public.product_teams) <> 1
     or (select count(*) from public.product_team_memberships) <> 1 then
    raise exception 'cross-team read must be denied by RLS';
  end if;

  -- Leaving a solo team ends its active membership and retires the team
  -- (checked as the owner: the departed team is not visible through RLS).
  execute 'reset role';
  if exists (select 1 from public.product_team_memberships where team_id = v_d and left_at is null) then
    raise exception 'leaving a solo team must end its active membership';
  end if;
  if (select retired_at from public.product_teams where id = v_d) is null then
    raise exception 'an emptied team must be retired';
  end if;
end $$;

-- 4. Leadership transfer, its cardinality and unauthorized attempts --------

do $$
declare
  v_a uuid;
  v_leaders int;
  v_leader uuid;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_a := public.product_current_team_id();

  -- A non-member cannot receive leadership.
  begin
    perform public.product_team_transfer_leadership('22222222-2222-4222-8222-222222222222');
    raise exception 'leadership must not transfer to a non-member';
  exception when sqlstate '22023' then null;
  end;

  -- u1 transfers to u4.
  perform public.product_team_transfer_leadership('44444444-4444-4444-8444-444444444444');

  select count(*) filter (where role = 'druzynowy'),
         (array_agg(user_id) filter (where role = 'druzynowy'))[1]
    into v_leaders, v_leader
  from public.product_team_memberships where team_id = v_a and left_at is null;
  if v_leaders <> 1 or v_leader <> '44444444-4444-4444-8444-444444444444' then
    raise exception 'exactly u4 must lead the team, got % leaders, leader %', v_leaders, v_leader;
  end if;

  -- The former leader is now a plain member and cannot transfer anymore.
  begin
    perform public.product_team_transfer_leadership('22222222-2222-4222-8222-222222222222');
    raise exception 'a member must not transfer leadership';
  exception when insufficient_privilege then null;
  end;
end $$;

-- 5. A leader with other members cannot leave through an invitation --------

do $$
declare
  v_inv uuid;
begin
  perform set_config('role', 'authenticated', true);

  -- u3 (leader of a solo team) invites u4 (leader of a two-member team).
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  v_inv := public.product_team_invite('invitee@example.com');

  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_accept_invitation(v_inv);
    raise exception 'a leader with other members must transfer first';
  exception when sqlstate '22023' then null;
  end;

  -- The refused accept changed nothing.
  if (select team_id from public.product_team_memberships
      where user_id = '44444444-4444-4444-8444-444444444444' and left_at is null)
     <> (select team_id from public.product_team_memberships
         where user_id = '11111111-1111-4111-8111-111111111111' and left_at is null) then
    raise exception 'the refused accept must not move the leader';
  end if;

  -- Expired invitations are refused too.
  execute 'reset role';
  update public.product_team_invitations
     set created_at = now() - interval '1 day', expires_at = now() - interval '1 minute'
   where id = v_inv;
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_accept_invitation(v_inv);
    raise exception 'an expired invitation must not be acceptable';
  exception when sqlstate '22023' then null;
  end;
end $$;

-- 5b. Email lifecycle: a confirmed change is mirrored on the next bootstrap -

do $$
begin
  perform set_config('role', 'authenticated', true);

  -- u3 changes their confirmed address (the signed JWT carries the new one).
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third-renamed@example.com"}', true);
  perform public.product_team_bootstrap();

  -- u4 leads a team: the old address no longer resolves, the new one does.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_invite('third@example.com');
    raise exception 'the stale address must no longer resolve';
  exception when sqlstate '22023' then null;
  end;
  perform public.product_team_invite('third-renamed@example.com');
end $$;

-- 5c. A retired team is closed: no member can join it, even via planted rows

do $$
declare
  v_retired uuid;
  v_inv uuid;
begin
  select id into v_retired from public.product_teams where retired_at is not null limit 1;
  if v_retired is null then raise exception 'expected a retired team'; end if;

  insert into public.product_team_invitations (team_id, invitee_id, invited_by)
  values (v_retired, '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444')
  returning id into v_inv;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third-renamed@example.com"}', true);
  begin
    perform public.product_team_accept_invitation(v_inv);
    raise exception 'a retired team must not accept members';
  exception when sqlstate '22023' then null;
  end;

  -- Even direct SQL cannot put an active member back into it.
  execute 'reset role';
  begin
    update public.product_team_memberships set left_at = now()
     where user_id = '33333333-3333-4333-8333-333333333333' and left_at is null;
    insert into public.product_team_memberships (team_id, user_id)
    values (v_retired, '33333333-3333-4333-8333-333333333333');
    set constraints all immediate;
    raise exception 'the guard must reject members in a retired team';
  exception when check_violation then null;
  end;

  if not exists (select 1 from public.product_team_memberships
                 where user_id = '33333333-3333-4333-8333-333333333333' and left_at is null) then
    raise exception 'the rejected write must be rolled back';
  end if;
end $$;

-- 6. The deferred guard rejects a leaderless team even for direct SQL ------

do $$
begin
  begin
    update public.product_team_memberships set role = 'member'
     where team_id = (select team_id from public.product_team_memberships
                      where user_id = '44444444-4444-4444-8444-444444444444'
                        and role = 'druzynowy' and left_at is null);
    set constraints all immediate;
    raise exception 'demoting the only drużynowy must be rejected';
  exception when check_violation then null;
  end;

  if (select count(*) from public.product_team_memberships
      where user_id = '44444444-4444-4444-8444-444444444444'
        and role = 'druzynowy' and left_at is null) <> 1 then
    raise exception 'the rejected demotion must leave the drużynowy in place';
  end if;

  -- The audit trail recorded the operations above.
  if (select count(*) from public.product_team_events) < 6 then
    raise exception 'audit trail is incomplete';
  end if;
end $$;

-- 7. anon gets nothing ------------------------------------------------------

do $$
begin
  perform set_config('role', 'anon', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'anon must not bootstrap';
  exception when insufficient_privilege then null;
  end;
  begin
    perform count(*) from public.product_teams;
    raise exception 'anon must not read teams';
  exception when insufficient_privilege then null;
  end;
end $$;

select 'PRODUCT_TEAMS_TEST_PASS' as result;
