-- PROPOSAL ONLY: nothing in this repository applies this file.
--
-- Custom access token hook (Postgres) that binds Supabase OAuth sessions to
-- the Product MCP resource. GoTrue runs the hook for every token issuance;
-- this function changes only tokens of explicitly approved OAuth clients and
-- only appends the MCP resource to `aud`. First-party browser sessions
-- (password, OTP, Google, anonymous, and refreshes of those) carry no
-- client_id and are returned unchanged.
--
-- Activation is a shared-Auth change owned by the deployment operator (see
-- README "OAuth token binding"), not by this repository:
--   1. install this function,
--   2. set the two database settings, for example
--        alter database postgres set product.mcp_oauth_client_ids = 'approved-client-id';
--        alter database postgres set product.mcp_resource_audience = 'https://mcp.zariszlif.pl/mcp';
--   3. configure GoTrue's custom access token hook, for example
--        [auth.hook.custom_access_token]
--        uri = 'pg-functions://postgres/public/product_mcp_access_token_hook'
--      and restart Auth.
--
-- "authenticated" must stay the first audience entry: GoTrue compares the
-- request audience with aud[0] (internal/api/user.go) and PostgREST validates
-- aud only when jwt-aud is configured. The function appends, never replaces.
-- It is idempotent, so refresh - which re-runs the hook with the session's
-- OAuth client id - does not duplicate the resource.

create or replace function public.product_mcp_access_token_hook(event jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  approved_client_ids text[] := array_remove(
    regexp_split_to_array(
      coalesce(current_setting('product.mcp_oauth_client_ids', true), ''),
      '\s*,\s*'
    ),
    ''
  );
  resource_audience text := nullif(current_setting('product.mcp_resource_audience', true), '');
  claims jsonb := event -> 'claims';
  client_id text := claims ->> 'client_id';
  current_aud jsonb := claims -> 'aud';
  audience text[];
begin
  if claims is null or client_id is null or client_id = ''
     or resource_audience is null or cardinality(approved_client_ids) = 0 then
    return event;
  end if;
  if not client_id = any (approved_client_ids) then
    return event;
  end if;

  if jsonb_typeof(current_aud) = 'array' then
    select array_agg(value order by ordinality) into audience
      from jsonb_array_elements_text(current_aud) with ordinality as t(value, ordinality);
  elsif jsonb_typeof(current_aud) = 'string' then
    audience := array[current_aud #>> '{}'];
  else
    return event;
  end if;

  if audience is null or resource_audience = any (audience) then
    return event;
  end if;

  return jsonb_set(event, '{claims,aud}', to_jsonb(audience || resource_audience));
end;
$$;

-- Only the Auth server may execute the hook; API roles may not.
grant execute on function public.product_mcp_access_token_hook(jsonb) to supabase_auth_admin;
revoke execute on function public.product_mcp_access_token_hook(jsonb) from public, anon, authenticated;
