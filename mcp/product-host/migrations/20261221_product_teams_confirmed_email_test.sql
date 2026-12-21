-- Fixture test for 20261221_product_teams_confirmed_email.sql (ZARI-685).
--
-- Runs against a disposable PostgreSQL database that already has the Supabase
-- shape the migration assumes: schema auth with auth.users(id, email,
-- email_confirmed_at), auth.uid() and auth.jwt() reading request.jwt.claims, and
-- the anon/authenticated roles. 20261221_product_teams.sql and then this
-- confirmed-email migration must already be applied; the Node test
-- (test/team-confirmed-email-migration.test.ts) builds that fixture, applies
-- each file and runs this one with
--   psql "$URL" -X -v ON_ERROR_STOP=1 -f 20261221_product_teams_confirmed_email_test.sql
-- Never point it at the live database.
--
-- Every check raises on failure; the last line prints the pass marker.

insert into auth.users (id, email, email_confirmed_at) values
  ('11111111-1111-4111-8111-111111111111', 'leader@example.com', now()),
  ('22222222-2222-4222-8222-222222222222', 'unconfirmed@example.com', null),
  ('33333333-3333-4333-8333-333333333333', null, now()),
  ('44444444-4444-4444-8444-444444444444', 'invitee@example.com', now())
on conflict (id) do nothing;

-- 1. A confirmed user enrolls; the JWT email claim is not authoritative ------

do $$
declare
  v_a uuid;
  v_a2 uuid;
  v_mirror text;
  v_members int;
  v_leaders int;
begin
  perform set_config('role', 'authenticated', true);
  -- The signed claim deliberately carries an older address.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"stale@example.com"}', true);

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

  execute 'reset role';
  select email_normalized into v_mirror
  from public.product_user_profiles
  where user_id = '11111111-1111-4111-8111-111111111111';
  if v_mirror is distinct from 'leader@example.com' then
    raise exception 'the mirror must follow auth.users, not the JWT claim: %', v_mirror;
  end if;
end $$;

-- 2. Unconfirmed, missing and malformed email are rejected before any write --

do $$
begin
  perform set_config('role', 'authenticated', true);

  -- Unconfirmed address (email_confirmed_at is null).
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"unconfirmed@example.com"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'an unconfirmed email must be rejected';
  exception when sqlstate '22023' then null;
  end;

  -- No address at all.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"someone@example.com"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'a missing auth.users email must be rejected';
  exception when sqlstate '22023' then null;
  end;

  -- Malformed address, even when confirmed.
  execute 'reset role';
  update auth.users set email = 'not-an-email'
   where id = '44444444-4444-4444-8444-444444444444';
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'a malformed email must be rejected';
  exception when sqlstate '22023' then null;
  end;

  execute 'reset role';
  update auth.users set email = 'invitee@example.com'
   where id = '44444444-4444-4444-8444-444444444444';
  -- None of the rejected calls left a mirror row, team or membership behind.
  if exists (select 1 from public.product_user_profiles
             where user_id in ('22222222-2222-4222-8222-222222222222',
                               '33333333-3333-4333-8333-333333333333',
                               '44444444-4444-4444-8444-444444444444')) then
    raise exception 'a rejected bootstrap must not write the email mirror';
  end if;
  if exists (select 1 from public.product_team_memberships
             where user_id in ('22222222-2222-4222-8222-222222222222',
                               '33333333-3333-4333-8333-333333333333',
                               '44444444-4444-4444-8444-444444444444')) then
    raise exception 'a rejected bootstrap must not create a membership';
  end if;
end $$;

-- 3. A stale identity with no auth.users row is unauthenticated --------------

do $$
begin
  execute 'reset role';
  insert into auth.users (id, email, email_confirmed_at)
  values ('66666666-6666-4666-8666-666666666666', 'deleted@example.com', now());
  delete from auth.users where id = '66666666-6666-4666-8666-666666666666';

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"66666666-6666-4666-8666-666666666666","email":"deleted@example.com"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'a token for a deleted identity must be rejected';
  exception when sqlstate '42501' then null;
  end;
end $$;

-- 4. A confirmed email change is reflected without a new token --------------

do $$
declare
  v_a uuid;
  v_inv uuid;
begin
  perform set_config('role', 'authenticated', true);

  -- u4 enrolls so the invite lifecycle has a second account.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  perform public.product_team_bootstrap();

  -- u1 changes the confirmed address; the still-valid JWT carries the old one.
  execute 'reset role';
  update auth.users
     set email = 'leader-renamed@example.com', email_confirmed_at = now()
   where id = '11111111-1111-4111-8111-111111111111';
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_a := public.product_team_bootstrap();

  execute 'reset role';
  if (select email_normalized from public.product_user_profiles
      where user_id = '11111111-1111-4111-8111-111111111111') is distinct from 'leader-renamed@example.com' then
    raise exception 'the mirror must follow the changed auth.users email';
  end if;

  -- The old address no longer resolves; the new one does.
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_invite('leader@example.com');
    raise exception 'the stale address must no longer resolve';
  exception when sqlstate '22023' then null;
  end;
  v_inv := public.product_team_invite('leader-renamed@example.com');
  if v_inv is null then raise exception 'the current address must resolve'; end if;

  -- An existing member is not provisioned a second team.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  if public.product_team_bootstrap() <> v_a then
    raise exception 'an existing member must keep their team';
  end if;
  execute 'reset role';
  if (select count(*) from public.product_team_memberships
      where user_id = '11111111-1111-4111-8111-111111111111' and left_at is null) <> 1 then
    raise exception 'an existing member must keep exactly one active membership';
  end if;
end $$;

-- 5. A duplicate normalized address is still rejected ------------------------

do $$
begin
  execute 'reset role';
  -- Same address as u4's mirror in another case/whitespace form.
  update auth.users
     set email = '  Invitee@Example.COM ', email_confirmed_at = now()
   where id = '22222222-2222-4222-8222-222222222222';
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"other@example.com"}', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'normalized email collision must be rejected';
  exception when unique_violation then null;
  end;

  execute 'reset role';
  if exists (select 1 from public.product_team_memberships
             where user_id = '22222222-2222-4222-8222-222222222222') then
    raise exception 'a colliding bootstrap must not create a team';
  end if;
end $$;

-- 6. Invitations follow the invitee's current confirmed Auth address --------

do $$
declare
  v_inv uuid;
begin
  perform set_config('role', 'authenticated', true);

  -- u1 changes the confirmed address again and does NOT bootstrap, so the
  -- email mirror still holds the previous address.
  execute 'reset role';
  update auth.users
     set email = 'leader-next@example.com', email_confirmed_at = now()
   where id = '11111111-1111-4111-8111-111111111111';
  perform set_config('role', 'authenticated', true);
  -- Caller u4 is a drużynowy of their own team.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);

  -- Before the invitee's next bootstrap.
  begin
    perform public.product_team_invite('leader-renamed@example.com');
    raise exception 'the stale mirror address must not resolve before bootstrap';
  exception when sqlstate '22023' then null;
  end;
  v_inv := public.product_team_invite('leader-next@example.com');
  if v_inv is null then raise exception 'the current Auth address must resolve before bootstrap'; end if;

  -- After the invitee's next bootstrap the mirror agrees; nothing regresses.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  perform public.product_team_bootstrap();
  execute 'reset role';
  if (select email_normalized from public.product_user_profiles
      where user_id = '11111111-1111-4111-8111-111111111111') is distinct from 'leader-next@example.com' then
    raise exception 'the mirror must follow the confirmed Auth address';
  end if;
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_invite('leader-renamed@example.com');
    raise exception 'the stale mirror address must not resolve after bootstrap';
  exception when sqlstate '22023' then null;
  end;
  v_inv := public.product_team_invite('leader-next@example.com');
  if v_inv is null then raise exception 'the current Auth address must still resolve after bootstrap'; end if;
end $$;

-- 7. An ambiguous normalized address is rejected ------------------------------

do $$
begin
  execute 'reset role';
  -- u1's Auth address now equals u4's mirrored address while u1's own mirror
  -- holds another one: two existing profiles behind one normalized address.
  update auth.users
     set email = 'invitee@example.com', email_confirmed_at = now()
   where id = '11111111-1111-4111-8111-111111111111';
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  begin
    perform public.product_team_invite('invitee@example.com');
    raise exception 'an ambiguous normalized address must be rejected';
  exception when unique_violation then null;
  end;
  execute 'reset role';
  update auth.users
     set email = 'leader-next@example.com'
   where id = '11111111-1111-4111-8111-111111111111';
end $$;

-- 8. anon gets nothing -------------------------------------------------------

do $$
begin
  perform set_config('role', 'anon', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'anon must not bootstrap';
  exception when insufficient_privilege then null;
  end;
end $$;

select 'PRODUCT_TEAMS_CONFIRMED_EMAIL_TEST_PASS' as result;
