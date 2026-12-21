-- Żar i Szlif — require a confirmed Supabase email for Product team enrollment (ZARI-685).
--
-- 20261221_product_teams.sql's product_team_bootstrap() mirrored the email from
-- the signed JWT `email` claim and only checked that it was non-empty. That
-- claim is not authoritative: it can be stale after an email change, it can
-- overwrite a newer mirrored address with an older one, and it proves nothing
-- about whether Supabase Auth confirmed the address. The enrollment contract
-- requires a confirmed email identity.
--
-- This additive migration replaces public.product_team_bootstrap() and
-- public.product_team_invite(text):
--   * bootstrap: the caller stays auth.uid(); no argument can select a user;
--     the address and its confirmation state come from the authoritative
--     auth.users row (email, email_confirmed_at), never from the token claim;
--     a token whose subject has no auth.users row (stale identity for a deleted
--     user) is rejected as unauthenticated (42501); absent, unconfirmed or
--     malformed email is rejected (22023) before any write; a
--     normalized-address collision still raises 23505;
--   * invite: the invitee is resolved by the current confirmed auth.users
--     address of an existing Product profile, not by the possibly stale
--     product_user_profiles mirror; an ambiguous normalized match is rejected
--     (23505) instead of picking one account; UUID relations, leader
--     authorization and invitation lifecycle are unchanged;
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

-- Invite by the invitee's current confirmed Auth address. The email mirror is
-- only refreshed on that user's next bootstrap, so resolving through it would
-- keep an old address working after an email change (ZARI-670 requires current
-- changes to be handled). Authorization, the invitation lifecycle and the
-- stored invitee UUID stay exactly as before.
create or replace function public.product_team_invite(p_email text) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_team uuid;
  v_invitee uuid;
  v_matches bigint;
  v_id uuid;
  v_inserted bigint;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+$' or char_length(v_email) > 320 then
    raise exception 'a valid email address is required' using errcode = '22023';
  end if;

  -- Serialize with leadership transfer on the same caller key: a transfer that
  -- commits first makes this caller a plain member, so the check below denies.
  perform pg_advisory_xact_lock(hashtext(v_user::text));

  select m.team_id into v_team
  from public.product_team_memberships m
  where m.user_id = v_user and m.role = 'druzynowy' and m.left_at is null
  for update;

  if v_team is null then
    raise exception 'only the drużynowy may invite' using errcode = '42501';
  end if;

  -- Only existing Product profiles are invitable, matched by their current
  -- confirmed Auth address. Two profiles behind one normalized address means
  -- the address no longer identifies one person: reject instead of guessing.
  select count(*), (array_agg(u.id))[1] into v_matches, v_invitee
  from auth.users u
  join public.product_user_profiles p on p.user_id = u.id
  where lower(btrim(coalesce(u.email, ''))) = v_email
    and u.email_confirmed_at is not null;

  if v_matches > 1 then
    raise exception 'that email matches more than one product account' using errcode = '23505';
  end if;
  if v_invitee is null then
    raise exception 'the invited person has no product account yet' using errcode = '22023';
  end if;
  if v_invitee = v_user then
    raise exception 'you already lead this team' using errcode = '22023';
  end if;

  -- An expired pending invitation must not block a fresh one.
  update public.product_team_invitations
     set revoked_at = now()
   where team_id = v_team and invitee_id = v_invitee
     and accepted_at is null and revoked_at is null and expires_at <= now();

  insert into public.product_team_invitations (team_id, invitee_id, invited_by)
  values (v_team, v_invitee, v_user)
  on conflict (team_id, invitee_id) where accepted_at is null and revoked_at is null
  do nothing;
  get diagnostics v_inserted = row_count;

  select i.id into v_id
  from public.product_team_invitations i
  where i.team_id = v_team and i.invitee_id = v_invitee
    and i.accepted_at is null and i.revoked_at is null;

  -- A retry returns the pending invitation without a second audit row.
  if v_inserted > 0 then
    insert into public.product_team_events (team_id, actor_id, invitee_id, action)
    values (v_team, v_user, v_invitee, 'invite');
  end if;

  return v_id;
end $$;

-- Both functions keep the corrected ACL from
-- 20261221_product_teams_function_grants.sql; restate them so a database that
-- applies this file right after the base migration is exact and anon never
-- regains EXECUTE.
revoke all on function public.product_team_bootstrap() from public, anon, authenticated;
grant execute on function public.product_team_bootstrap() to authenticated;
revoke all on function public.product_team_invite(text) from public, anon, authenticated;
grant execute on function public.product_team_invite(text) to authenticated;

commit;
