-- Rollback for 20261221_product_teams_confirmed_email.sql (ZARI-685).
--
-- Restores the previous public.product_team_bootstrap() definition from
-- 20261221_product_teams.sql. It changes no data: the email mirror, teams,
-- memberships, invitations and audit rows stay exactly as they are.
--
-- The narrowed EXECUTE grants are kept on purpose (same reasoning as
-- 20261221_product_teams_function_grants_rollback.sql): re-opening anon EXECUTE
-- requires explicit owner/security approval, never an automatic rollback.
--
-- Applying this rollback re-opens the unverified JWT-email behavior, so it is
-- only for reverting the source change, not for keeping the product running
-- with unconfirmed enrollment.

begin;

create or replace function public.product_team_bootstrap() returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_email text := lower(btrim(coalesce(auth.jwt() ->> 'email', '')));
  v_team uuid;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_email = '' then
    raise exception 'a verified email identity is required' using errcode = '22023';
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

revoke all on function public.product_team_bootstrap() from public, anon, authenticated;
grant execute on function public.product_team_bootstrap() to authenticated;

commit;
