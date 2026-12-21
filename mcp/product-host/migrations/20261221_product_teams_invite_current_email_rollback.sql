-- Rollback for 20261221_product_teams_invite_current_email.sql (ZARI-690).
--
-- Restores the previous public.product_team_invite(text) definition, which
-- resolved the invitee through public.product_user_profiles.email_normalized.
-- It changes no data and keeps the narrowed EXECUTE grants (authenticated only,
-- never anon or PUBLIC). Re-applying it re-opens the stale-address lookup after
-- an email change; it is only for reverting the source change.
--
-- Apply after the forward migration with psql as the migration owner.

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

  select p.user_id into v_invitee
  from public.product_user_profiles p
  where p.email_normalized = v_email;

  if v_invitee is null then
    raise exception 'the invited person has no product account yet' using errcode = '22023';
  end if;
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

revoke all on function public.product_team_invite(text) from public, anon, authenticated;
grant execute on function public.product_team_invite(text) to authenticated;

commit;
