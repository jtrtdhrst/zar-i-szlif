-- Żar i Szlif — invitation recipients can read their own invitations (ZARI-682).
--
-- 20261221_product_teams.sql let only a team's drużynowy read
-- public.product_team_invitations, so an invited person could not discover an
-- invitation addressed to them: the Web had to ask them for its UUID out of
-- band. This additive migration adds one SELECT policy for the invitee next to
-- the unchanged leader policy:
--   * authenticated may read only rows whose invitee_id is auth.uid();
--   * the leader policy, every other table policy, the existing select-only
--     table grants and all rows are unchanged;
--   * no write, no public email directory and no shared Auth/default privilege
--     change.
--
-- The row filter is identity, not state: a recipient also sees their own
-- expired, revoked or accepted invitations, so the client can show why one is
-- no longer actionable. Acceptance stays product_team_accept_invitation(uuid):
-- the invitation id is still the capability and the function re-checks the
-- invitee, expiry and state.
--
-- Must run after 20261221_product_teams.sql. Apply with psql as the migration
-- owner, then verify with:
--   select polname, polcmd, pg_get_expr(polqual, polrelid)
--   from pg_policy
--   where polrelid = 'public.product_team_invitations'::regclass
--   order by polname;
--
-- Rollback: 20261221_product_teams_invitation_recipient_rollback.sql
-- Fixture test: 20261221_product_teams_invitation_recipient_test.sql

begin;

drop policy if exists product_team_invitations_select_invitee on public.product_team_invitations;
create policy product_team_invitations_select_invitee on public.product_team_invitations
  for select to authenticated using (invitee_id = auth.uid());

commit;
