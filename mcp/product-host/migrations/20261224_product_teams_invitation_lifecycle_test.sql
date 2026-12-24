-- Fixture test for 20261224_product_teams_invitation_lifecycle.sql (ZARI-773).
--
-- Runs against a disposable PostgreSQL database that already has the Supabase
-- shape the migrations assume: schema auth with auth.users(id, email,
-- email_confirmed_at, is_sso_user), the partial unique email index, auth.uid()
-- and auth.jwt() reading request.jwt.claims, and the anon/authenticated roles.
-- 20261221_product_teams.sql, 20261221_product_teams_confirmed_email.sql,
-- 20261221_product_teams_invite_current_email.sql,
-- 20261221_product_teams_email_resolution_consistency.sql and then this
-- migration must already be applied; the Node test
-- (test/team-invitation-lifecycle-migration.test.ts) builds that fixture and
-- runs this file with
--   psql "$URL" -X -v ON_ERROR_STOP=1 -f 20261224_product_teams_invitation_lifecycle_test.sql
-- Never point it at the live database.
--
-- Every check raises on failure; the last line prints the pass marker.

insert into auth.users (id, email, email_confirmed_at) values
  ('11111111-1111-4111-8111-111111111111', 'leader@example.com', now()),
  ('22222222-2222-4222-8222-222222222222', 'second@example.com', now()),
  ('33333333-3333-4333-8333-333333333333', 'third@example.com', now()),
  ('44444444-4444-4444-8444-444444444444', 'fourth@example.com', now()),
  ('55555555-5555-4555-8555-555555555555', 'fifth@example.com', now())
on conflict (id) do nothing;

-- Setup: every fixture user bootstraps a personal team; u5 joins u1's team as
-- a plain member so member-role denial can be tested.
do $$
declare
  v_a uuid;
  v_inv uuid;
begin
  perform set_config('role', 'authenticated', true);

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_a := public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  perform public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  perform public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"fourth@example.com"}', true);
  perform public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"55555555-5555-4555-8555-555555555555","email":"fifth@example.com"}', true);
  perform public.product_team_bootstrap();

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_inv := public.product_team_invite('fifth@example.com');
  perform set_config('request.jwt.claims',
    '{"sub":"55555555-5555-4555-8555-555555555555","email":"fifth@example.com"}', true);
  perform public.product_team_accept_invitation(v_inv);
end $$;

-- 1. Authorization, cross-team denial, anon and direct-write denial ---------

do $$
declare
  v_inv uuid;
  v_n int;
begin
  perform set_config('role', 'authenticated', true);

  -- u1 invites u3; the invitee can discover their own pending invitation.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_inv := public.product_team_invite('third@example.com');

  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  select count(*) into v_n from public.product_team_invitations where id = v_inv;
  if v_n <> 1 then raise exception 'the invitee must see their own invitation'; end if;

  -- The invitee still leads their own personal team, but not the inviting
  -- team: another team's invitation is reported only as not found.
  begin
    perform public.product_team_revoke_invitation(v_inv);
    raise exception 'an invitation recipient must not revoke a foreign invitation';
  exception when sqlstate 'P0002' then null;
  end;
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'an invitation recipient must not resend a foreign invitation';
  exception when sqlstate 'P0002' then null;
  end;

  -- A plain member of the inviting team is denied the same way.
  perform set_config('request.jwt.claims',
    '{"sub":"55555555-5555-4555-8555-555555555555","email":"fifth@example.com"}', true);
  begin
    perform public.product_team_revoke_invitation(v_inv);
    raise exception 'only the druzynowy may revoke invitations';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'only the druzynowy may resend invitations';
  exception when sqlstate '42501' then null;
  end;

  -- A leader of another team gets the same not-found answer as an unknown id:
  -- another team's invitation is never revealed.
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  begin
    perform public.product_team_revoke_invitation(v_inv);
    raise exception 'a foreign invitation must not be revocable';
  exception when sqlstate 'P0002' then null;
  end;
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'a foreign invitation must not be resendable';
  exception when sqlstate 'P0002' then null;
  end;

  -- Missing id is not found as well.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_revoke_invitation('99999999-9999-4999-8999-999999999999');
    raise exception 'an unknown invitation must not be revocable';
  exception when sqlstate 'P0002' then null;
  end;

  -- Table grants stay select-only.
  begin
    update public.product_team_invitations set revoked_at = now() where id = v_inv;
    raise exception 'authenticated must not update invitations directly';
  exception when insufficient_privilege then null;
  end;

  -- anon gets no EXECUTE on either action.
  perform set_config('role', 'anon', true);
  begin
    perform public.product_team_revoke_invitation(v_inv);
    raise exception 'anon must not revoke';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'anon must not resend';
  exception when insufficient_privilege then null;
  end;
end $$;

-- 2. Revoke is idempotent, terminal for accept/resend, and a fresh invite works

do $$
declare
  v_inv uuid;
  v_inv_again uuid;
  v_rev1 timestamptz;
  v_rev2 timestamptz;
  v_team uuid;
  v_n int;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_team := public.product_current_team_id();
  select id into v_inv from public.product_team_invitations
  where team_id = v_team and invitee_id = '33333333-3333-4333-8333-333333333333'
    and accepted_at is null and revoked_at is null;

  v_rev1 := public.product_team_revoke_invitation(v_inv);
  if v_rev1 is null then raise exception 'revoke must return the revocation timestamp'; end if;
  v_rev2 := public.product_team_revoke_invitation(v_inv);
  if v_rev2 <> v_rev1 then
    raise exception 'revoke retry must return the same timestamp: % vs %', v_rev1, v_rev2;
  end if;

  -- The invitee can still see the terminal state, but cannot accept it.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  select count(*) into v_n from public.product_team_invitations
  where id = v_inv and revoked_at = v_rev1 and accepted_at is null;
  if v_n <> 1 then raise exception 'the revoked invitation state must be visible to its recipient'; end if;
  begin
    perform public.product_team_accept_invitation(v_inv);
    raise exception 'a revoked invitation must not be acceptable';
  exception when sqlstate '22023' then null;
  end;

  -- A leader cannot resend a revoked invitation, and cannot duplicate it.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'a revoked invitation must not be resent';
  exception when sqlstate '22023' then null;
  end;
  v_inv_again := public.product_team_invite('third@example.com');
  if v_inv_again = v_inv then
    raise exception 'a revoked invitation must not be duplicated on re-invite';
  end if;
  select count(*) into v_n from public.product_team_invitations
  where team_id = v_team and invitee_id = '33333333-3333-4333-8333-333333333333';
  if v_n <> 2 then
    raise exception 're-invite after revoke must create exactly one new row, got % total', v_n;
  end if;

  -- The new invitation is accepted; accepted invitations are immutable.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  v_team := public.product_team_accept_invitation(v_inv_again);

  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  begin
    perform public.product_team_revoke_invitation(v_inv_again);
    raise exception 'an accepted invitation must not be revoked';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.product_team_resend_invitation(v_inv_again);
    raise exception 'an accepted invitation must not be resent';
  exception when sqlstate '22023' then null;
  end;
end $$;

-- 3. Expiry, resend extension and acceptance ---------------------------------

do $$
declare
  v_inv uuid;
  v_team uuid;
  v_exp1 timestamptz;
  v_exp2 timestamptz;
  v_created timestamptz;
  v_created_after timestamptz;
  v_n int;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_team := public.product_current_team_id();
  v_inv := public.product_team_invite('fourth@example.com');

  -- Member and foreign leader cannot resend.
  perform set_config('request.jwt.claims',
    '{"sub":"33333333-3333-4333-8333-333333333333","email":"third@example.com"}', true);
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'only the druzynowy may resend invitations';
  exception when sqlstate '42501' then null;
  end;
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'a foreign invitation must not be resendable';
  exception when sqlstate 'P0002' then null;
  end;

  -- Simulate an expired pending invitation (owner fixture setup).
  execute 'reset role';
  update public.product_team_invitations
     set created_at = now() - interval '20 days',
         expires_at = now() - interval '1 day'
   where id = v_inv
   returning created_at into v_created;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"fourth@example.com"}', true);
  begin
    perform public.product_team_accept_invitation(v_inv);
    raise exception 'an expired invitation must not be acceptable before resend';
  exception when sqlstate '22023' then null;
  end;

  -- Resend extends the same row from now; no replacement id and no duplicate.
  perform set_config('request.jwt.claims',
    '{"sub":"11111111-1111-4111-8111-111111111111","email":"leader@example.com"}', true);
  v_exp1 := public.product_team_resend_invitation(v_inv);
  if v_exp1 <= now() + interval '13 days' then
    raise exception 'resend must extend expiry at least 13 days ahead, got %', v_exp1;
  end if;
  v_exp2 := public.product_team_resend_invitation(v_inv);
  if v_exp2 < v_exp1 then
    raise exception 'resend retry must not shorten expiry: % vs %', v_exp2, v_exp1;
  end if;

  execute 'reset role';
  select count(*), min(created_at) into v_n, v_created_after
  from public.product_team_invitations where id = v_inv;
  if v_n <> 1 then
    raise exception 'resend must keep one invitation row, got %', v_n;
  end if;
  if v_created_after <> v_created then
    raise exception 'resend must not change the invitation identity or creation time';
  end if;

  -- The refreshed invitation is acceptable again.
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"44444444-4444-4444-8444-444444444444","email":"fourth@example.com"}', true);
  if public.product_team_accept_invitation(v_inv) <> v_team then
    raise exception 'resend must make the invitation acceptable again';
  end if;
end $$;

-- 4. A retired team's pending invitation cannot be resent --------------------

do $$
declare
  v_inv uuid;
  v_b uuid;
  v_rev timestamptz;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  v_b := public.product_current_team_id();
  v_inv := public.product_team_invite('fourth@example.com');

  execute 'reset role';
  update public.product_teams set retired_at = now() where id = v_b;

  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    '{"sub":"22222222-2222-4222-8222-222222222222","email":"second@example.com"}', true);
  begin
    perform public.product_team_resend_invitation(v_inv);
    raise exception 'a retired team invitation must not be resent';
  exception when sqlstate '22023' then null;
  end;

  -- Revoking the stale invitation is still allowed and terminal.
  v_rev := public.product_team_revoke_invitation(v_inv);
  if v_rev is null then raise exception 'revoking a retired team invitation must succeed'; end if;
end $$;

select 'PRODUCT_TEAMS_INVITATION_LIFECYCLE_TEST_PASS' as result;
