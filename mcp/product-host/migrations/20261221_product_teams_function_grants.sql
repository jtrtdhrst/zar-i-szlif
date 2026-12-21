-- Żar i Szlif — effective EXECUTE grants for the Product team functions (ZARI-677).
--
-- 20261221_product_teams.sql revoked EXECUTE from PUBLIC, but Supabase's
-- schema-level default privileges also grant EXECUTE explicitly to anon,
-- authenticated and service_role on every new public function. A
-- `revoke ... from public` does not remove those explicit grants, so after the
-- migration anon could execute all seven team functions and authenticated
-- could execute the trigger helper directly.
--
-- This corrective migration narrows only the seven functions created by
-- 20261221_product_teams.sql:
--   * PUBLIC and anon: no EXECUTE on any of them;
--   * authenticated: EXECUTE only on the six intended entry points, not on
--     product_team_memberships_guard (it is a trigger, not an RPC surface);
--   * service_role, the function owner and operator roles keep their access;
--   * shared default privileges, tables, policies, data rows and unrelated
--     functions are not touched.
--
-- Must run after 20261221_product_teams.sql. Apply with psql as the migration
-- owner (postgres), then verify the effective privileges with:
--   select p.proname,
--          has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
--          has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
--          has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role
--   from pg_proc p
--   where p.pronamespace = 'public'::regnamespace and p.proname like 'product\_%'
--   order by 1;
--
-- Rollback: 20261221_product_teams_function_grants_rollback.sql. It keeps the
-- narrowed grants: restoring the broader ones requires explicit approval.

begin;

revoke all on function public.product_current_team_id() from public, anon, authenticated;
revoke all on function public.product_is_team_leader() from public, anon, authenticated;
revoke all on function public.product_team_bootstrap() from public, anon, authenticated;
revoke all on function public.product_team_invite(text) from public, anon, authenticated;
revoke all on function public.product_team_accept_invitation(uuid) from public, anon, authenticated;
revoke all on function public.product_team_transfer_leadership(uuid) from public, anon, authenticated;
revoke all on function public.product_team_memberships_guard() from public, anon, authenticated;

grant execute on function public.product_current_team_id() to authenticated;
grant execute on function public.product_is_team_leader() to authenticated;
grant execute on function public.product_team_bootstrap() to authenticated;
grant execute on function public.product_team_invite(text) to authenticated;
grant execute on function public.product_team_accept_invitation(uuid) to authenticated;
grant execute on function public.product_team_transfer_leadership(uuid) to authenticated;

commit;
