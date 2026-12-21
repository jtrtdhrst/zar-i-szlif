-- Isolated test for 20261220_oauth_mcp_resource_audience_hook.sql.
--
-- Run in a scratch Postgres, never the live Supabase database:
--   create role anon nologin;
--   create role authenticated nologin;
--   create role supabase_auth_admin nologin;
--   psql -v ON_ERROR_STOP=1 -f 20261220_oauth_mcp_resource_audience_hook.sql \
--                                 -f 20261220_oauth_mcp_resource_audience_hook_test.sql
--
-- Every assertion raises on failure; the transaction is rolled back.

begin;

set local product.mcp_oauth_client_ids = 'client-a, client-b';
set local product.mcp_resource_audience = 'https://mcp.example.test/mcp';

do $$
declare
  resource constant text := 'https://mcp.example.test/mcp';
  base_claims jsonb := jsonb_build_object(
    'iss', 'https://auth.example.test/auth/v1',
    'sub', '11111111-1111-4111-8111-111111111111',
    'role', 'authenticated',
    'email', 'user@example.test',
    'session_id', '22222222-2222-4222-8222-222222222222',
    'aal', 'aal1',
    'iat', 1766000000,
    'exp', 1766003600
  );
  input jsonb;
  output jsonb;
begin
  -- Approved client, string aud: the resource is appended and
  -- "authenticated" stays first.
  input := jsonb_build_object(
    'user_id', base_claims ->> 'sub',
    'authentication_method', 'oauth',
    'claims', base_claims || jsonb_build_object('aud', 'authenticated', 'client_id', 'client-a')
  );
  output := public.product_mcp_access_token_hook(input);
  if output -> 'claims' -> 'aud' <> jsonb_build_array('authenticated', resource) then
    raise exception 'string aud: expected [authenticated, resource], got %',
      output -> 'claims' -> 'aud';
  end if;
  if output -> 'claims' ->> 'sub' <> base_claims ->> 'sub'
     or output -> 'claims' ->> 'client_id' <> 'client-a'
     or output -> 'claims' ->> 'exp' <> base_claims ->> 'exp'
     or output -> 'claims' ->> 'iss' <> base_claims ->> 'iss' then
    raise exception 'string aud: unrelated claims were not preserved: %', output -> 'claims';
  end if;

  -- Approved client, array aud: existing entries and their order are kept.
  input := jsonb_build_object(
    'authentication_method', 'oauth',
    'claims', base_claims || jsonb_build_object(
      'aud', jsonb_build_array('authenticated', 'other'), 'client_id', 'client-b')
  );
  output := public.product_mcp_access_token_hook(input);
  if output -> 'claims' -> 'aud' <> jsonb_build_array('authenticated', 'other', resource) then
    raise exception 'array aud: unexpected %', output -> 'claims' -> 'aud';
  end if;

  -- Refresh runs the hook again on an already-bound token: no duplicate.
  output := public.product_mcp_access_token_hook(
    jsonb_set(output, '{authentication_method}', '"token_refresh"'));
  if output -> 'claims' -> 'aud' <> jsonb_build_array('authenticated', 'other', resource) then
    raise exception 'refresh/idempotency: unexpected %', output -> 'claims' -> 'aud';
  end if;

  -- Unapproved OAuth client: unchanged.
  input := jsonb_build_object(
    'authentication_method', 'oauth',
    'claims', base_claims || jsonb_build_object('aud', 'authenticated', 'client_id', 'client-z')
  );
  if public.product_mcp_access_token_hook(input) <> input then
    raise exception 'unapproved client was modified';
  end if;

  -- First-party session (no client_id): unchanged.
  input := jsonb_build_object(
    'authentication_method', 'password',
    'claims', base_claims || jsonb_build_object('aud', 'authenticated')
  );
  if public.product_mcp_access_token_hook(input) <> input then
    raise exception 'first-party session was modified';
  end if;

  -- No aud: nothing is invented.
  input := jsonb_build_object(
    'authentication_method', 'oauth',
    'claims', base_claims || jsonb_build_object('client_id', 'client-a')
  );
  if public.product_mcp_access_token_hook(input) <> input then
    raise exception 'token without aud was modified';
  end if;
end;
$$;

-- Without activation settings the hook is a no-op. That fails closed: the MCP
-- still rejects OAuth tokens that lack the resource audience.
reset product.mcp_oauth_client_ids;
reset product.mcp_resource_audience;
do $$
declare
  input jsonb := jsonb_build_object(
    'claims', jsonb_build_object('aud', 'authenticated', 'client_id', 'client-a'));
begin
  if public.product_mcp_access_token_hook(input) <> input then
    raise exception 'hook must be a no-op without activation settings';
  end if;
end;
$$;

rollback;
