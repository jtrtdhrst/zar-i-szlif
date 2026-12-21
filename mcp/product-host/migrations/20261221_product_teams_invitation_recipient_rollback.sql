-- Rollback for 20261221_product_teams_invitation_recipient.sql.
--
-- Drops only the invitee policy added by the forward migration. The leader policy,
-- table grants and every invitation row stay untouched, so re-running the
-- forward migration afterwards is supported. The whole-feature rollback
-- remains 20261221_product_teams_rollback.sql.

begin;

drop policy if exists product_team_invitations_select_invitee on public.product_team_invitations;

commit;
