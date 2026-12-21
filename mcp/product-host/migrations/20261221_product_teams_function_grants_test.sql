-- Fixture test for 20261221_product_teams_function_grants.sql.
--
-- Runs against a disposable PostgreSQL database that already has the Supabase
-- shape the migration assumes: schema auth with auth.users(id), auth.uid() and
-- auth.jwt() reading request.jwt.claims, the anon/authenticated/service_role
-- roles and Supabase's schema default privileges that grant EXECUTE on new
-- public functions to those roles. 20261221_product_teams.sql and then the
-- corrective migration must already be applied; the Node test
-- (test/team-function-grants-migration.test.ts) builds that fixture, applies
-- each file and runs this one with
--   psql "$URL" -X -v ON_ERROR_STOP=1 -f 20261221_product_teams_function_grants_test.sql
-- Never point it at the live database.
--
-- Every check raises on failure; the last line prints the pass marker.

-- 1. Effective EXECUTE privileges match the intended surface -----------------

do $$
declare
  v record;
  v_count int := 0;
begin
  for v in
    select p.oid, p.proname, p.proacl
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname like 'product\_%'
    order by p.proname
  loop
    v_count := v_count + 1;

    if has_function_privilege('anon', v.oid, 'EXECUTE') then
      raise exception 'anon must not execute %', v.proname;
    end if;

    if not has_function_privilege('service_role', v.oid, 'EXECUTE') then
      raise exception 'service_role must keep execute on %', v.proname;
    end if;

    if v.proname = 'product_team_memberships_guard' then
      if has_function_privilege('authenticated', v.oid, 'EXECUTE') then
        raise exception 'authenticated must not execute the trigger helper';
      end if;
    elsif not has_function_privilege('authenticated', v.oid, 'EXECUTE') then
      raise exception 'authenticated must execute %', v.proname;
    end if;

    -- has_function_privilege can also be satisfied through PUBLIC, so read
    -- the stored ACL too: no PUBLIC or explicit anon entry may survive.
    if exists (
      select 1 from aclexplode(v.proacl) a
      where a.privilege_type = 'EXECUTE' and (a.grantee = 0 or a.grantee = 'anon'::regrole)
    ) then
      raise exception 'PUBLIC or anon keeps an explicit EXECUTE entry on %', v.proname;
    end if;

    if v.proname = 'product_team_memberships_guard' and exists (
      select 1 from aclexplode(v.proacl) a
      where a.privilege_type = 'EXECUTE' and a.grantee = 'authenticated'::regrole
    ) then
      raise exception 'the trigger helper keeps an explicit authenticated EXECUTE entry';
    end if;
  end loop;

  if v_count <> 7 then
    raise exception 'expected the seven team functions, found %', v_count;
  end if;
end $$;

-- 2. The intended authenticated entry point still works ----------------------

insert into auth.users (id) values ('66666666-6666-4666-8666-666666666666')
on conflict do nothing;

do $$
begin
  perform set_config('request.jwt.claims',
    '{"sub":"66666666-6666-4666-8666-666666666666","email":"grants@example.com"}', true);
  perform set_config('role', 'authenticated', true);
  if public.product_team_bootstrap() is null then
    raise exception 'authenticated bootstrap must return a team';
  end if;
end $$;

-- 3. Anonymous calls are denied by the function ACL, not by the body ---------

do $$
begin
  perform set_config('role', 'anon', true);
  begin
    perform public.product_team_bootstrap();
    raise exception 'anon must not bootstrap';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.product_current_team_id();
    raise exception 'anon must not execute a team helper';
  exception when insufficient_privilege then null;
  end;
end $$;

select 'PRODUCT_TEAMS_FUNCTION_GRANTS_TEST_PASS' as result;
