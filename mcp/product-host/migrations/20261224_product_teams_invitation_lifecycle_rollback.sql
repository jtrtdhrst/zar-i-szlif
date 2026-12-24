-- Rollback for 20261224_product_teams_invitation_lifecycle.sql (ZARI-773).
--
-- Drops only the two functions this migration created. Existing teams,
-- memberships, invitations, audit rows and the narrowed grants stay exactly as
-- they are; re-applying the forward migration after this rollback is safe.
--
-- Apply with psql as the migration owner.

begin;

drop function if exists public.product_team_resend_invitation(uuid);
drop function if exists public.product_team_revoke_invitation(uuid);

commit;
