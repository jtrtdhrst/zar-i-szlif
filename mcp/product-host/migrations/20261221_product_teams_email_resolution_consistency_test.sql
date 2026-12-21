-- Fixture test for 20261221_product_teams_email_resolution_consistency.sql (ZARI-691).
--
-- Runs against a disposable PostgreSQL database that already has the Supabase
-- shape the migration assumes: schema auth with auth.users(id, email,
-- email_confirmed_at, is_sso_user), the partial unique email index of the real
-- service (UNIQUE(email) WHERE is_sso_user = false), auth.uid() and auth.jwt()
-- reading request.jwt.claims, and
-- the anon/authenticated roles. 20261221_product_teams.sql, then
-- 20261221_product_teams_confirmed_email.sql, then
-- 20261221_product_teams_invite_current_email.sql and then this migration must
-- already be applied; the Node test
-- (test/team-email-resolution-consistency-migration.test.ts) builds that
-- fixture, applies each file and runs this one with
--   psql "$URL" -X -v ON_ERROR_STOP=1 -f 20261221_product_teams_email_resolution_consistency_test.sql
-- Never point it at the live database.
--
-- Every check raises on failure; the last line prints the pass marker.

insert into auth.users (id, email, email_confirmed_at) values
  ('11111111-1111-4111-8111-111111111111', 'leader@example.com', now()),
  ('22222222-2222-4222-8222-222222222222', 'second@example.com', now()),
  ('44444444-4444-4444-8444-444444444444', 'invitee@example.com', now()),
  ('55555555-5555-4555-8555-555555555555', 'unconfirmed@example.com', now()),
  ('77777777-7777-4777-8777-777777777777', 'partner@example.com', now())
on conflict (id) do nothing;

-- Setup: every fixture user gets a Product profile and a personal team.
do $$
declare
  v_ids uuid[];
  v_id uuid;
begin
  select array_agg(id) into v_ids from auth.users
  where id in ('11111111-1111-4111-8111-111111111111',
               '22222222-2222-4222-8222-222222222222',
               '44444444-4444-4444-8444-444444444444',
               '55555555-5555-4555-8555-555555555555',
               '77777777-7777-4777-8777-777777777777');
  foreach v_id in array v_ids
  loop
    perform set_config('role', 'authenticated', true);
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_id, 'email', 'stale@example.com')::text, true);
    perform public.product_team_bootstrap();
    execute 'reset role';
  end loop;
end $$;

-- 1. Normal behavior: the current address resolves, retries are idempotent ---

do $$
declare
  v_inv uuid;
  v_again uuid;
  v_n int;
  v_invitee uuid;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);

  v_inv := public.product_team_invite('invitee@example.com');
  if v_inv is null then raise exception 'the current address must resolve'; end if;
  v_again := public.product_team_invite('  Invitee@Example.COM ');
  if v_again <> v_inv then
    raise exception 'invite retry must return the pending invitation: % vs %', v_inv, v_again;
  end if;

  execute 'reset role';
  select count(*) into v_n from public.product_team_invitations
  where team_id = (select team_id from public.product_team_memberships
                   where user_id = '11111111-1111-4111-8111-111111111111' and left_at is null);
  if v_n <> 1 then raise exception 'a retry must not duplicate the invitation, got %', v_n; end if;
  select invitee_id into v_invitee from public.product_team_invitations where id = v_inv;
  if v_invitee <> '44444444-4444-4444-8444-444444444444' then
    raise exception 'the invitation must store the stable invitee UUID, got %', v_invitee;
  end if;
end $$;

-- 2. Bootstrap still refreshes the mirror and resolves by the current address -

do $$
declare
  v_inv uuid;
  v_mirror text;
  v_teams int;
  v_memberships int;
begin
  execute 'reset role';
  select id into v_inv from public.product_team_invitations
  where invitee_id = '44444444-4444-4444-8444-444444444444'
    and accepted_at is null and revoked_at is null;

  -- Auth changes the confirmed address; the mirror is not refreshed yet.
  update auth.users
     set email = 'invitee-renamed@example.com', email_confirmed_at = now()
   where id = '44444444-4444-4444-8444-444444444444';

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_invite('invitee@example.com');
    raise exception 'the old address must not resolve before the next bootstrap';
  exception when sqlstate '22023' then null;
  end;

  -- The invitee's next bootstrap follows auth.users, not the stale token.
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"invitee@example.com"}', true);
  perform public.product_team_bootstrap();
  execute 'reset role';

  select email_normalized into v_mirror from public.product_user_profiles
  where user_id = '44444444-4444-4444-8444-444444444444';
  if v_mirror is distinct from 'invitee-renamed@example.com' then
    raise exception 'the mirror must follow auth.users after the bootstrap: %', v_mirror;
  end if;
  select count(*) into v_teams from public.product_team_memberships
  where user_id = '44444444-4444-4444-8444-444444444444' and left_at is null;
  if v_teams <> 1 then raise exception 'bootstrap must stay idempotent, got % memberships', v_teams; end if;
  select count(*) into v_memberships from public.product_team_invitations where id = v_inv;
  if v_memberships <> 1 then raise exception 'bootstrap must not touch invitations'; end if;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_invite('invitee@example.com');
    raise exception 'the old address must not resolve after the next bootstrap';
  exception when sqlstate '22023' then null;
  end;
  if public.product_team_invite('invitee-renamed@example.com') <> v_inv then
    raise exception 'the new address must still return the pending invitation';
  end if;
end $$;

-- 3. Ambiguity is still rejected and creates nothing -------------------------

do $$
declare
  v_n int;
begin
  execute 'reset role';
  select count(*) into v_n from public.product_team_invitations
  where team_id = (select team_id from public.product_team_memberships
                   where user_id = '11111111-1111-4111-8111-111111111111' and left_at is null);

  -- A second Product profile now shares the invitee's current Auth address.
  -- The installed auth.users email index is UNIQUE(email) WHERE
  -- is_sso_user = false, and GoTrue lets an SSO identity share an address, so
  -- the synthetic duplicate is marked as an SSO user.
  update auth.users
     set email = 'invitee-renamed@example.com', email_confirmed_at = now(), is_sso_user = true
   where id = '77777777-7777-4777-8777-777777777777';

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_invite('invitee-renamed@example.com');
    raise exception 'an ambiguous address must be rejected';
  exception when sqlstate '21000' then null;
  end;

  execute 'reset role';
  if (select count(*) from public.product_team_invitations
      where team_id = (select team_id from public.product_team_memberships
                       where user_id = '11111111-1111-4111-8111-111111111111' and left_at is null)) <> v_n then
    raise exception 'an ambiguous address must not create an invitation';
  end if;
  update auth.users set email = 'partner@example.com', is_sso_user = false
   where id = '77777777-7777-4777-8777-777777777777';
end $$;

-- 4. Unconfirmed addresses still do not resolve ------------------------------

do $$
begin
  execute 'reset role';
  update auth.users set email_confirmed_at = null
   where id = '55555555-5555-4555-8555-555555555555';

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_invite('unconfirmed@example.com');
    raise exception 'an unconfirmed address must not resolve';
  exception when sqlstate '22023' then null;
  end;
end $$;

select 'PRODUCT_TEAMS_EMAIL_RESOLUTION_CONSISTENCY_TEST_PASS' as result;
