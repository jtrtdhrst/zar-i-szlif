-- Rollback for 20261221_product_teams_email_resolution_consistency.sql (ZARI-691).
--
-- Restores the definitions from ZARI-685 (#259) and ZARI-690 (#260):
--   * public.product_team_bootstrap() reads auth.users before taking the
--     per-user advisory lock again;
--   * public.product_team_invite(text) counts the matching confirmed Auth
--     emails and selects the invitee UUID in a separate statement again.
--
-- It changes no data and keeps the narrowed EXECUTE grants (authenticated
-- only, never anon or PUBLIC). Re-applying it re-opens the two concurrency
-- windows this issue closes; it is only for reverting the source change.
--
-- Apply after the forward migration with psql as the migration owner.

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

  perform pg_advisory_xact_lock(hashtext(v_user::text));

  select m.team_id into v_team
  from public.product_team_memberships m
  where m.user_id = v_user and m.role = 'druzynowy' and m.left_at is null
  for update;

  if v_team is null then
    raise exception 'only the drużynowy may invite' using errcode = '42501';
  end if;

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

  if v_inserted > 0 then
    insert into public.product_team_events (team_id, actor_id, invitee_id, action)
    values (v_team, v_user, v_invitee, 'invite');
  end if;

  return v_id;
end $$;

revoke all on function public.product_team_bootstrap() from public, anon, authenticated;
grant execute on function public.product_team_bootstrap() to authenticated;
revoke all on function public.product_team_invite(text) from public, anon, authenticated;
grant execute on function public.product_team_invite(text) to authenticated;

commit;
