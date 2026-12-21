-- Rollback for 20261221_product_teams.sql.
--
-- Drops only what the forward migration created: the five tables first (their
-- policies, indexes, triggers and grants go with them), then the functions
-- they referenced. It deletes the team rows and their history, so it preserves
-- existing data only in the sense that it never touches auth.users or another
-- feature's tables: dump the five tables below first if team data must
-- survive. Re-running the forward migration afterwards is supported.

begin;

drop table if exists public.product_team_events;
drop table if exists public.product_team_invitations;
drop table if exists public.product_team_memberships;
drop table if exists public.product_user_profiles;
drop table if exists public.product_teams;

drop function if exists public.product_team_transfer_leadership(uuid);
drop function if exists public.product_team_accept_invitation(uuid);
drop function if exists public.product_team_invite(text);
drop function if exists public.product_team_bootstrap();
drop function if exists public.product_is_team_leader();
drop function if exists public.product_current_team_id();
drop function if exists public.product_team_memberships_guard();

commit;
