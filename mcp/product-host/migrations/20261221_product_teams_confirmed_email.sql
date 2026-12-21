-- Żar i Szlif — require a confirmed Supabase email for Product team enrollment (ZARI-685).
--
-- 20261221_product_teams.sql's product_team_bootstrap() mirrored the email from
-- the signed JWT `email` claim and only checked that it was non-empty. That
-- claim is not authoritative: it can be stale after an email change, it can
-- overwrite a newer mirrored address with an older one, and it proves nothing
-- about whether Supabase Auth confirmed the address. The enrollment contract
-- requires a confirmed email identity.
--
-- This additive migration replaces only public.product_team_bootstrap():
--   * the caller stays auth.uid(); no argument can select a user;
--   * the address and its confirmation state come from the authoritative
--     auth.users row (email, email_confirmed_at), never from the token claim;
--   * a token whose subject has no auth.users row (stale identity for a deleted
--     user) is rejected as unauthenticated (42501);
--   * absent, unconfirmed or malformed email is rejected (22023) before any
--     write; a normalized-address collision still raises 23505;
--   * the email mirror, memberships, idempotency, the per-user advisory lock,
--     every other function, policy, grant and row are unchanged.
--
-- The already-applied migrations stay untouched and in place.
--
-- Must run after 20261221_product_teams.sql. Apply with psql as the migration
-- owner, then verify the definition and effective grants:
--   select pg_get_functiondef('public.product_team_bootstrap()'::regprocedure);
--   select has_function_privilege('anon', 'public.product_team_bootstrap()', 'EXECUTE') as anon,
--          has_function_privilege('authenticated', 'public.product_team_bootstrap()', 'EXECUTE') as authenticated;
--
-- Rollback: 20261221_product_teams_confirmed_email_rollback.sql
-- Fixture test: 20261221_product_teams_confirmed_email_test.sql

begin;

create or replace function public.product_team_bootstrap() returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_email text;
  v_confirmed timestamptz;
  v_team uuid;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  -- Auth owns the current address and its confirmation state: the JWT email
  -- claim may be stale and says nothing about confirmation.
  select lower(btrim(coalesce(u.email, ''))), u.email_confirmed_at
    into v_email, v_confirmed
  from auth.users u
  where u.id = v_user;

  if not found then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_confirmed is null or v_email = '' then
    raise exception 'a confirmed email identity is required' using errcode = '22023';
  end if;
  if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+$' or char_length(v_email) > 320 then
    raise exception 'a valid email address is required' using errcode = '22023';
  end if;

  -- Serialize provisioning per user so two concurrent first calls agree.
  perform pg_advisory_xact_lock(hashtext(v_user::text));

  insert into public.product_user_profiles (user_id, email_normalized)
  values (v_user, v_email)
  on conflict (user_id) do update
    set email_normalized = excluded.email_normalized,
        updated_at = now()
    where public.product_user_profiles.email_normalized <> excluded.email_normalized;

  select m.team_id into v_team
  from public.product_team_memberships m
  where m.user_id = v_user and m.left_at is null;

  if v_team is not null then
    return v_team;
  end if;

  insert into public.product_teams (name, created_by)
  values ('Moja drużyna', v_user)
  returning id into v_team;

  insert into public.product_team_memberships (team_id, user_id, role)
  values (v_team, v_user, 'druzynowy');

  insert into public.product_team_events (team_id, actor_id, action)
  values (v_team, v_user, 'bootstrap');

  return v_team;
end $$;

-- The function keeps the corrected ACL from
-- 20261221_product_teams_function_grants.sql; restate the bootstrap part so a
-- database that applies this file right after the base migration is exact and
-- anon never regains EXECUTE.
revoke all on function public.product_team_bootstrap() from public, anon, authenticated;
grant execute on function public.product_team_bootstrap() to authenticated;

commit;
