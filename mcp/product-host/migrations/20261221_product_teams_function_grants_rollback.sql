-- Rollback for 20261221_product_teams_function_grants.sql.
--
-- The forward migration only narrows function EXECUTE grants; it changes no
-- data. A literal rollback would re-open anon EXECUTE on all seven team
-- functions and authenticated EXECUTE on the trigger helper, so this file
-- deliberately restores nothing and preserves every row and the narrowed ACLs.
--
-- Only after explicit owner/security approval may an operator restore the
-- pre-correction grants by hand (never automatically):
--
--   begin;
--   grant execute on function public.product_current_team_id() to anon;
--   grant execute on function public.product_is_team_leader() to anon;
--   grant execute on function public.product_team_bootstrap() to anon;
--   grant execute on function public.product_team_invite(text) to anon;
--   grant execute on function public.product_team_accept_invitation(uuid) to anon;
--   grant execute on function public.product_team_transfer_leadership(uuid) to anon;
--   grant execute on function public.product_team_memberships_guard() to anon, authenticated;
--   commit;
--
-- service_role already keeps its EXECUTE grant and needs no restore. The
-- whole-feature rollback remains 20261221_product_teams_rollback.sql.

begin;
-- intentional no-op: keep the narrowed grants
commit;
