-- Żar i Szlif — resolve invitations by the current confirmed Auth email (ZARI-690).
--
-- public.product_team_invite(p_email) resolved the invitee only through
-- public.product_user_profiles.email_normalized. That mirror is refreshed by
-- product_team_bootstrap(), so after a confirmed Auth email change and before
-- the invitee's next bootstrap the old address still resolved to that Product
-- user and the new address did not resolve at all.
--
-- This additive migration replaces only public.product_team_invite(text):
--   * the caller stays auth.uid() and the drużynowy check, the per-caller
--     advisory lock and the invitation idempotency are unchanged;
--   * the invitee is resolved from the current auth.users email (lowercased
--     and trimmed) of an existing Product profile, and only when that address
--     is confirmed; the mirror is no longer the lookup key;
--   * a normalized address matching more than one Product profile is
--     rejected (21000) instead of picking one; an absent, unconfirmed or
--     unknown address keeps the existing 22023 rejection;
--   * the invitation still stores the invitee UUID, never the address, and
--     the function still returns only the invitation id;
--   * no row, table, policy, other function or shared Auth setting is changed.
--
-- Must run after 20261221_product_teams.sql and after
-- 20261221_product_teams_confirmed_email.sql (ZARI-685). The already-applied
-- migrations stay untouched and in place.
--
-- Apply with psql as the migration owner, then verify the definition and the
-- effective grants:
--   select pg_get_functiondef('public.product_team_invite(text)'::regprocedure);
--   select has_function_privilege('anon', 'public.product_team_invite(text)', 'EXECUTE') as anon,
--          has_function_privilege('authenticated', 'public.product_team_invite(text)', 'EXECUTE') as authenticated;
--
-- Rollback: 20261221_product_teams_invite_current_email_rollback.sql
-- Fixture test: 20261221_product_teams_invite_current_email_test.sql

begin;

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

  -- Auth owns the current address; the mirror may still hold the previous one
  -- until the invitee's next bootstrap. Only existing Product profiles are
  -- inviteable, and only with a confirmed address.
  select count(*) into v_matches
  from public.product_user_profiles p
  join auth.users u on u.id = p.user_id
  where lower(btrim(u.email)) = v_email
    and u.email_confirmed_at is not null;

  if v_matches > 1 then
    raise exception 'the email address matches more than one account' using errcode = '21000';
  end if;
  if v_matches = 0 then
    raise exception 'the invited person has no product account yet' using errcode = '22023';
  end if;

  select p.user_id into v_invitee
  from public.product_user_profiles p
  join auth.users u on u.id = p.user_id
  where lower(btrim(u.email)) = v_email
    and u.email_confirmed_at is not null;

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

-- Keep the corrected ACL from 20261221_product_teams_function_grants.sql:
-- authenticated only, never anon or PUBLIC.
revoke all on function public.product_team_invite(text) from public, anon, authenticated;
grant execute on function public.product_team_invite(text) to authenticated;

commit;
