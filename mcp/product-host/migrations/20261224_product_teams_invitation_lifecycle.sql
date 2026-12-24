-- Żar i Szlif — invitation revoke and resend lifecycle (ZARI-773).
--
-- Completes the invitation lifecycle on top of 20261221_product_teams.sql:
-- issue and accept already exist; expiry is enforced by accept/invite; this
-- additive migration adds the two missing leader actions:
--
--   * public.product_team_revoke_invitation(p_invitation_id uuid)
--       active drużynowy of the invitation's own team only; marks an
--       unaccepted invitation revoked_at = now(). Retrying on an already
--       revoked invitation returns the same revoked_at without a second write.
--       An accepted invitation cannot be revoked (22023); a foreign or absent
--       invitation is 'invitation not found' (P0002) so another team's rows
--       are never revealed.
--
--   * public.product_team_resend_invitation(p_invitation_id uuid)
--       same leader/team authorization; extends expires_at to now() + 14 days
--       on the same invitation row (same capability id, no duplicate row, no
--       email send). It can revive an expired pending invitation; accepted,
--       revoked or retired-team invitations are rejected (22023).
--
-- Both functions serialize on the caller's advisory lock (consistent with
-- invite/accept/transfer) and lock the invitation row, so a concurrent
-- revoke/accept/resend cannot both apply. Writes stay inside SECURITY DEFINER;
-- authenticated keeps SELECT-only table access and anon gets no EXECUTE.
--
-- Must run after 20261221_product_teams.sql and
-- 20261221_product_teams_email_resolution_consistency.sql.
-- Apply with psql as the migration owner, then verify the definitions and
-- effective grants:
--   select pg_get_functiondef('public.product_team_revoke_invitation(uuid)'::regprocedure);
--   select pg_get_functiondef('public.product_team_resend_invitation(uuid)'::regprocedure);
--   select has_function_privilege('anon', 'public.product_team_revoke_invitation(uuid)', 'EXECUTE') as anon_revoke,
--          has_function_privilege('authenticated', 'public.product_team_revoke_invitation(uuid)', 'EXECUTE') as authenticated_revoke,
--          has_function_privilege('anon', 'public.product_team_resend_invitation(uuid)', 'EXECUTE') as anon_resend,
--          has_function_privilege('authenticated', 'public.product_team_resend_invitation(uuid)', 'EXECUTE') as authenticated_resend;
--
-- Rollback: 20261224_product_teams_invitation_lifecycle_rollback.sql
-- Fixture test: 20261224_product_teams_invitation_lifecycle_test.sql

begin;

-- Revoke -------------------------------------------------------------------

create or replace function public.product_team_revoke_invitation(p_invitation_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_team uuid;
  v_inv public.product_team_invitations%rowtype;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_invitation_id is null then
    raise exception 'invitation not found' using errcode = 'P0002';
  end if;

  perform pg_advisory_xact_lock(hashtext(v_user::text));

  select m.team_id into v_team
  from public.product_team_memberships m
  where m.user_id = v_user and m.role = 'druzynowy' and m.left_at is null
  for update;

  if v_team is null then
    raise exception 'only the drużynowy may revoke invitations' using errcode = '42501';
  end if;

  select * into v_inv
  from public.product_team_invitations i
  where i.id = p_invitation_id and i.team_id = v_team
  for update;

  if not found then
    raise exception 'invitation not found' using errcode = 'P0002';
  end if;
  if v_inv.accepted_at is not null then
    raise exception 'invitation has already been used' using errcode = '22023';
  end if;
  if v_inv.revoked_at is not null then
    return v_inv.revoked_at;
  end if;

  update public.product_team_invitations
     set revoked_at = now()
   where id = v_inv.id
   returning revoked_at into v_inv.revoked_at;

  return v_inv.revoked_at;
end $$;

-- Resend -------------------------------------------------------------------

create or replace function public.product_team_resend_invitation(p_invitation_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_team uuid;
  v_inv public.product_team_invitations%rowtype;
  v_expires timestamptz;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_invitation_id is null then
    raise exception 'invitation not found' using errcode = 'P0002';
  end if;

  perform pg_advisory_xact_lock(hashtext(v_user::text));

  select m.team_id into v_team
  from public.product_team_memberships m
  where m.user_id = v_user and m.role = 'druzynowy' and m.left_at is null
  for update;

  if v_team is null then
    raise exception 'only the drużynowy may resend invitations' using errcode = '42501';
  end if;

  select * into v_inv
  from public.product_team_invitations i
  where i.id = p_invitation_id and i.team_id = v_team
  for update;

  if not found then
    raise exception 'invitation not found' using errcode = 'P0002';
  end if;
  if v_inv.accepted_at is not null then
    raise exception 'invitation has already been used' using errcode = '22023';
  end if;
  if v_inv.revoked_at is not null then
    raise exception 'invitation is no longer valid' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.product_teams t
    where t.id = v_team and t.retired_at is not null
  ) then
    raise exception 'the team is no longer active' using errcode = '22023';
  end if;

  update public.product_team_invitations
     set expires_at = now() + interval '14 days'
   where id = v_inv.id
   returning expires_at into v_expires;

  return v_expires;
end $$;

-- Function grants: authenticated callers only, never PUBLIC or anon.
revoke all on function public.product_team_revoke_invitation(uuid) from public, anon, authenticated;
grant execute on function public.product_team_revoke_invitation(uuid) to authenticated;
revoke all on function public.product_team_resend_invitation(uuid) from public, anon, authenticated;
grant execute on function public.product_team_resend_invitation(uuid) to authenticated;

commit;
