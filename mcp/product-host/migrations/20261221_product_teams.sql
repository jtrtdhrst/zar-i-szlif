-- Żar i Szlif — Product teams, membership and leadership (ZARI-670).
--
-- Additive and forward-only:
--   * public.product_teams            one row per team ("drużyna")
--   * public.product_team_memberships one ACTIVE membership per user and at
--                                     most one ACTIVE "drużynowy" per team
--   * public.product_user_profiles    normalized email mirror keyed by the
--                                     stable auth user UUID; no API grants
--   * public.product_team_invitations leader-issued invitations by invitee UUID
--   * public.product_team_events      append-only audit of team operations
--
-- Invariants are enforced by the database, not the client:
--   * a user has at most one ACTIVE membership (partial unique index), so a
--     concurrent double join cannot create two teams for one user;
--   * a team has at most one ACTIVE drużynowy (partial unique index) and, while
--     it has any ACTIVE member, exactly one (deferred constraint trigger);
--   * the drużynowy is a membership row of that same team, so the leader
--     always belongs to the team they lead.
--
-- Writes go through SECURITY DEFINER functions only: no table DML is granted
-- to `authenticated`. The email mirror is never readable through the API; it
-- exists for normalized lookup/invites and stays inside the definer boundary
-- (see README for the residual PII note).
--
-- A migration is not a license for producer-side live database writes: this
-- file is shipped in the repository and applied by the operator/controller with
-- psql against the target Supabase database. Agents never run it.
--
-- Rollback: 20261221_product_teams_rollback.sql
-- Fixture test: 20261221_product_teams_test.sql

begin;

-- Teams --------------------------------------------------------------------

create table if not exists public.product_teams (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  -- Set when the last ACTIVE member leaves: the row stays as history but can
  -- never accept members again.
  retired_at timestamptz,
  constraint product_teams_name_bounded
    check (char_length(btrim(name)) between 1 and 80)
);

-- Normalized email mirror, keyed by the stable auth user UUID -------------
-- Supabase Auth owns auth.users.email and normalizes it at signup. This table
-- mirrors only the normalized value so invitations can resolve an email to a
-- UUID without ever exposing the address. It has RLS, no policy and no grant:
-- only the SECURITY DEFINER functions below touch it.
--
-- Known boundary (ZARI-669): GoTrue allows an SSO user to share an email with a
-- non-SSO user, so `unique` can reject the second such account here. The
-- product has no SSO sign-in today; revisit before enabling SSO.

create table if not exists public.product_user_profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email_normalized text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint product_user_profiles_email_normalized check (
    email_normalized = lower(btrim(email_normalized))
    and char_length(email_normalized) between 3 and 320
    and email_normalized ~ '^[^[:space:]@]+@[^[:space:]@]+$'
  ),
  constraint product_user_profiles_email_unique unique (email_normalized)
);

-- Memberships --------------------------------------------------------------

create table if not exists public.product_team_memberships (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.product_teams (id) on delete restrict,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member',
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  constraint product_team_memberships_role_valid check (role in ('druzynowy', 'member')),
  constraint product_team_memberships_left_consistent
    check (left_at is null or left_at >= joined_at)
);

-- One ACTIVE team per user: the "exactly one team" cardinality under
-- concurrency (a second concurrent join waits on this index and then fails).
create unique index if not exists product_team_memberships_one_active_per_user
  on public.product_team_memberships (user_id) where left_at is null;

-- At most one ACTIVE drużynowy per team. Together with the deferred trigger
-- below this is exactly one while the team has members.
create unique index if not exists product_team_memberships_one_leader_per_team
  on public.product_team_memberships (team_id)
  where left_at is null and role = 'druzynowy';

create index if not exists product_team_memberships_team_active_idx
  on public.product_team_memberships (team_id) where left_at is null;

-- Invitations --------------------------------------------------------------

create table if not exists public.product_team_invitations (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.product_teams (id) on delete cascade,
  invitee_id uuid not null references auth.users (id) on delete cascade,
  invited_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz,
  revoked_at timestamptz,
  constraint product_team_invitations_expiry_after_create
    check (expires_at > created_at),
  constraint product_team_invitations_resolved_once
    check (accepted_at is null or revoked_at is null)
);

-- One pending invitation per team and invitee: retrying an invite returns the
-- existing row instead of duplicating it.
create unique index if not exists product_team_invitations_pending_unique
  on public.product_team_invitations (team_id, invitee_id)
  where accepted_at is null and revoked_at is null;

create index if not exists product_team_invitations_invitee_pending_idx
  on public.product_team_invitations (invitee_id)
  where accepted_at is null and revoked_at is null;

-- Audit --------------------------------------------------------------------

create table if not exists public.product_team_events (
  id bigint generated always as identity primary key,
  team_id uuid not null references public.product_teams (id) on delete cascade,
  actor_id uuid not null,
  invitee_id uuid,
  action text not null,
  occurred_at timestamptz not null default now(),
  constraint product_team_events_action_valid
    check (action in ('bootstrap', 'invite', 'accept', 'leave', 'transfer'))
);

create index if not exists product_team_events_team_idx
  on public.product_team_events (team_id, id);

-- Helpers ------------------------------------------------------------------
-- SECURITY DEFINER so the RLS policies can ask about the caller without
-- recursing into the memberships policy. They expose only the caller's own
-- team id / leader flag.

create or replace function public.product_current_team_id() returns uuid
language sql stable security definer set search_path = ''
as $$
  select m.team_id
  from public.product_team_memberships m
  where m.user_id = auth.uid() and m.left_at is null
  limit 1
$$;

create or replace function public.product_is_team_leader() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1
    from public.product_team_memberships m
    where m.user_id = auth.uid() and m.role = 'druzynowy' and m.left_at is null
  )
$$;

-- RLS ----------------------------------------------------------------------
-- Enabled, not forced: the SECURITY DEFINER functions run as the table owner
-- and are the only writers. Members read only their own team; invitations are
-- visible to that team's drużynowy only; profiles are not readable through the
-- API; events are readable by the team for its own history.

alter table public.product_teams enable row level security;
alter table public.product_team_memberships enable row level security;
alter table public.product_user_profiles enable row level security;
alter table public.product_team_invitations enable row level security;
alter table public.product_team_events enable row level security;

drop policy if exists product_teams_select_own_team on public.product_teams;
create policy product_teams_select_own_team on public.product_teams
  for select to authenticated using (id = public.product_current_team_id());

drop policy if exists product_team_memberships_select_own_team on public.product_team_memberships;
create policy product_team_memberships_select_own_team on public.product_team_memberships
  for select to authenticated using (team_id = public.product_current_team_id());

drop policy if exists product_team_invitations_select_leader on public.product_team_invitations;
create policy product_team_invitations_select_leader on public.product_team_invitations
  for select to authenticated using (
    team_id = public.product_current_team_id() and public.product_is_team_leader()
  );

drop policy if exists product_team_events_select_own_team on public.product_team_events;
create policy product_team_events_select_own_team on public.product_team_events
  for select to authenticated using (team_id = public.product_current_team_id());

-- Table grants -------------------------------------------------------------
-- Explicit so anon can never reach these tables and authenticated gets reads
-- only: every write is a function call. Supabase default privileges otherwise
-- grant more than this.

revoke all on table public.product_teams from anon, authenticated;
revoke all on table public.product_team_memberships from anon, authenticated;
revoke all on table public.product_user_profiles from anon, authenticated;
revoke all on table public.product_team_invitations from anon, authenticated;
revoke all on table public.product_team_events from anon, authenticated;

grant select on table public.product_teams to authenticated;
grant select on table public.product_team_memberships to authenticated;
grant select on table public.product_team_invitations to authenticated;
grant select on table public.product_team_events to authenticated;

-- Deferred guard: a team with ACTIVE members must have exactly one drużynowy.
-- The partial unique index above caps it at one; this trigger rejects a commit
-- that would leave zero (a demoted leader, a leader leaving, a deleted user).
-- A team with no ACTIVE member is allowed to have no leader (history only).

create or replace function public.product_team_memberships_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team uuid := coalesce(new.team_id, old.team_id);
  v_members bigint;
  v_leaders bigint;
  v_retired timestamptz;
begin
  select count(*), count(*) filter (where role = 'druzynowy')
    into v_members, v_leaders
  from public.product_team_memberships
  where team_id = v_team and left_at is null;

  select t.retired_at into v_retired
  from public.product_teams t
  where t.id = v_team;

  if v_retired is not null and v_members > 0 then
    raise exception 'team % is retired and cannot have active members', v_team
      using errcode = '23514';
  end if;

  if v_members > 0 and v_leaders <> 1 then
    raise exception 'team % must have exactly one active drużynowy', v_team
      using errcode = '23514';
  end if;
  return null;
end $$;

drop trigger if exists product_team_memberships_guard on public.product_team_memberships;
create constraint trigger product_team_memberships_guard
  after insert or update or delete on public.product_team_memberships
  deferrable initially deferred
  for each row execute function public.product_team_memberships_guard();

-- Operations ---------------------------------------------------------------
-- The caller's identity is always auth.uid() from the verified JWT; no
-- argument can set or change a user, team or role.

-- Provision or return the caller's team. A confirmed application user with no
-- membership starts in an isolated personal team as its drużynowy. The email
-- mirror is refreshed from the signed JWT claim, so an email change is
-- reflected on the next call and a normalized collision is rejected.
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

-- Invite a product account by normalized email. Only the caller's own team's
-- drużynowy may invite, and the invitation stores the invitee UUID, never the
-- address. Retrying returns the pending invitation id.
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

  select p.user_id into v_invitee
  from public.product_user_profiles p
  where p.email_normalized = v_email;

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

-- Accept an invitation addressed to the caller. The caller leaves a previous
-- team in the same transaction; a drużynowy with other members must transfer
-- leadership first, and a solo leader's emptied team is retired as history. A
-- retry after success returns the same team without a second membership.
create or replace function public.product_team_accept_invitation(p_invitation_id uuid) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_inv public.product_team_invitations%rowtype;
  v_current uuid;
  v_other_members bigint;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext(v_user::text));

  select * into v_inv
  from public.product_team_invitations i
  where i.id = p_invitation_id
  for update;

  if not found or v_inv.invitee_id <> v_user then
    raise exception 'invitation not found' using errcode = 'P0002';
  end if;
  if v_inv.revoked_at is not null or v_inv.expires_at <= now() then
    raise exception 'invitation is no longer valid' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.product_teams t
    where t.id = v_inv.team_id and t.retired_at is not null
  ) then
    raise exception 'the team is no longer active' using errcode = '22023';
  end if;

  select m.team_id into v_current
  from public.product_team_memberships m
  where m.user_id = v_user and m.left_at is null;

  if v_current = v_inv.team_id then
    update public.product_team_invitations
       set accepted_at = coalesce(accepted_at, now())
     where id = v_inv.id;
    return v_inv.team_id;
  end if;
  if v_inv.accepted_at is not null then
    raise exception 'invitation has already been used' using errcode = '22023';
  end if;

  if v_current is not null then
    if exists (
      select 1 from public.product_team_memberships m
      where m.team_id = v_current and m.user_id = v_user
        and m.role = 'druzynowy' and m.left_at is null
    ) then
      select count(*) into v_other_members
      from public.product_team_memberships m
      where m.team_id = v_current and m.left_at is null and m.user_id <> v_user;
      if v_other_members > 0 then
        raise exception 'transfer leadership of your current team first' using errcode = '22023';
      end if;
    end if;

    update public.product_team_memberships
       set left_at = now()
     where user_id = v_user and left_at is null;

    insert into public.product_team_events (team_id, actor_id, action)
    values (v_current, v_user, 'leave');

    -- An emptied team is explicitly retired: kept as history, never reusable,
    -- and its pending invitations are revoked.
    if not exists (
      select 1 from public.product_team_memberships m
      where m.team_id = v_current and m.left_at is null
    ) then
      update public.product_teams
         set retired_at = now()
       where id = v_current and retired_at is null;
      update public.product_team_invitations
         set revoked_at = now()
       where team_id = v_current and accepted_at is null and revoked_at is null;
    end if;
  end if;

  insert into public.product_team_memberships (team_id, user_id)
  values (v_inv.team_id, v_user);

  update public.product_team_invitations
     set accepted_at = now()
   where id = v_inv.id;

  insert into public.product_team_events (team_id, actor_id, action)
  values (v_inv.team_id, v_user, 'accept');

  return v_inv.team_id;
end $$;

-- Transfer the drużynowy role to another ACTIVE member of the same team. The
-- demotion and the promotion happen in one transaction, so the team is never
-- leaderless from any other session's point of view.
create or replace function public.product_team_transfer_leadership(p_new_leader uuid) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_team uuid;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_new_leader is null or p_new_leader = v_user then
    raise exception 'a different member must become drużynowy' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext(v_user::text));

  select m.team_id into v_team
  from public.product_team_memberships m
  where m.user_id = v_user and m.role = 'druzynowy' and m.left_at is null
  for update;

  if v_team is null then
    raise exception 'only the drużynowy may transfer leadership' using errcode = '42501';
  end if;

  -- Serialize against joins, leaves and other transfers on this team.
  perform 1 from public.product_team_memberships m
  where m.team_id = v_team and m.left_at is null
  for update;

  if not exists (
    select 1 from public.product_team_memberships m
    where m.team_id = v_team and m.user_id = p_new_leader and m.left_at is null
  ) then
    raise exception 'the new drużynowy must be an active member of this team' using errcode = '22023';
  end if;

  update public.product_team_memberships
     set role = 'member'
   where team_id = v_team and user_id = v_user and left_at is null;

  update public.product_team_memberships
     set role = 'druzynowy'
   where team_id = v_team and user_id = p_new_leader and left_at is null;

  insert into public.product_team_events (team_id, actor_id, invitee_id, action)
  values (v_team, v_user, p_new_leader, 'transfer');
end $$;

-- Function grants: authenticated callers only, and no function is an RPC
-- surface for anon.

revoke all on function public.product_current_team_id() from public;
revoke all on function public.product_is_team_leader() from public;
revoke all on function public.product_team_bootstrap() from public;
revoke all on function public.product_team_invite(text) from public;
revoke all on function public.product_team_accept_invitation(uuid) from public;
revoke all on function public.product_team_transfer_leadership(uuid) from public;
revoke all on function public.product_team_memberships_guard() from public;

grant execute on function public.product_current_team_id() to authenticated;
grant execute on function public.product_is_team_leader() to authenticated;
grant execute on function public.product_team_bootstrap() to authenticated;
grant execute on function public.product_team_invite(text) to authenticated;
grant execute on function public.product_team_accept_invitation(uuid) to authenticated;
grant execute on function public.product_team_transfer_leadership(uuid) to authenticated;

commit;
