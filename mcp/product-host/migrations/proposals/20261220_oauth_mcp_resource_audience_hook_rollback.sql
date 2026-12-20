-- Rollback for 20261220_oauth_mcp_resource_audience_hook.sql.
-- Replace `postgres` with the actual database name if it differs.

revoke execute on function public.product_mcp_access_token_hook(jsonb) from supabase_auth_admin;
drop function if exists public.product_mcp_access_token_hook(jsonb);

alter database postgres reset product.mcp_oauth_client_ids;
alter database postgres reset product.mcp_resource_audience;

-- Also remove or disable GoTrue's custom access token hook configuration
-- ([auth.hook.custom_access_token] / GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI) and
-- restart Auth. Without that, Auth keeps calling a function that no longer
-- exists and every token issuance fails closed.
