// Contract for the operator-applied ZARI-677 corrective team-function grants
// migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database with Supabase-shaped default privileges (it creates the
// anon/authenticated/service_role roles and the auth fixture) and is skipped
// unless MIGRATION_TEAMS_GRANTS_TEST_URL is set and psql is on PATH. Never
// point it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const TEAMS_TEST = "20261221_product_teams_test.sql";
const FORWARD = "20261221_product_teams_function_grants.sql";
const ROLLBACK = "20261221_product_teams_function_grants_rollback.sql";
const TEST_SQL = "20261221_product_teams_function_grants_test.sql";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

// SQL without comments, so documentation examples are not mistaken for code.
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

// Statements without comments, normalized to single spaces.
function statements(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => statement !== "");
}

const SIX_INTENDED = [
  "public.product_current_team_id()",
  "public.product_is_team_leader()",
  "public.product_team_accept_invitation(uuid)",
  "public.product_team_bootstrap()",
  "public.product_team_invite(text)",
  "public.product_team_transfer_leadership(uuid)",
];

test("forward narrows exactly the seven team functions", () => {
  const sql = code(forward);
  const revoked = [...sql.matchAll(/revoke all on function ([^;]+?) from public, anon, authenticated;/g)]
    .map((match) => match[1]?.replace(/\s+/g, " "))
    .sort();
  assert.deepEqual(revoked, [
    ...SIX_INTENDED,
    "public.product_team_memberships_guard()",
  ].sort());

  const granted = [...sql.matchAll(/grant execute on function ([^;]+?) to authenticated;/g)]
    .map((match) => match[1]?.replace(/\s+/g, " "))
    .sort();
  assert.deepEqual(granted, SIX_INTENDED);
  // The trigger helper is not an RPC surface.
  assert.ok(!granted.includes("public.product_team_memberships_guard()"));
});

test("forward never widens access or changes shared defaults", () => {
  const sql = code(forward);
  assert.doesNotMatch(sql, /alter default privileges/i);
  assert.doesNotMatch(sql, /grant[^;]*\bto\s+(anon|public|service_role)\b/i);
  assert.doesNotMatch(sql, /grant[^;]*\bon table\b/i);
  assert.doesNotMatch(sql, /service_role/i);
  assert.doesNotMatch(sql, /(insert into|update|delete from|alter table|create table|create policy|drop policy|drop function)/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("rollback restores nothing without explicit approval", () => {
  assert.deepEqual(statements(rollback), ["begin", "commit"]);
  assert.match(rollback, /grant execute on function public\.product_team_bootstrap\(\) to anon;/);
  assert.match(rollback, /explicit owner\/security approval/);
  assert.match(rollback, /20261221_product_teams_rollback\.sql/);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "anon must not execute",
    "service_role must keep execute",
    "authenticated must not execute the trigger helper",
    "PUBLIC or anon keeps an explicit EXECUTE entry",
    "the trigger helper keeps an explicit authenticated EXECUTE entry",
    "authenticated bootstrap must return a team",
    "anon must not bootstrap",
    "anon must not execute a team helper",
    "PRODUCT_TEAMS_FUNCTION_GRANTS_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_GRANTS_TEST_URL === undefined
    ? "MIGRATION_TEAMS_GRANTS_TEST_URL not set"
    : hasPsql
      ? false
      : "psql not on PATH";

function psql(url: string, args: string[]): string {
  const result = spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", ...args], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function apply(url: string, name: string): string {
  const result = spawnSync(
    "psql",
    [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-f", migrationPath(name)],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("live grants SQL: reproduces Supabase defaults, narrows, is idempotent", { skip: liveSkip }, () => {
  const url = process.env.MIGRATION_TEAMS_GRANTS_TEST_URL;
  assert.ok(url);

  const roles = ["anon", "authenticated", "service_role"];
  const existingRoles = new Set(
    psql(url, ["-c", `select rolname from pg_roles where rolname in ('anon','authenticated','service_role')`]).split("\n"),
  );
  const createdAuthSchema =
    psql(url, ["-c", "select count(*) from pg_namespace where nspname = 'auth'"]) === "0";

  try {
    psql(url, [
      "-c",
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'anon') then execute 'create role anon nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'create role authenticated nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'service_role') then execute 'create role service_role nologin bypassrls'; end if;
       end $$;`,
    ]);
    // Supabase's installed default privileges: new public functions get
    // explicit EXECUTE for all three API roles, not just PUBLIC.
    psql(url, [
      "-c",
      "alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;",
    ]);
    // The Supabase auth surface the migration and the fixture rely on.
    psql(url, [
      "-c",
      `create schema if not exists auth;
       create table if not exists auth.users (id uuid primary key);
       create or replace function auth.uid() returns uuid language sql stable as $fn$
         select nullif(coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb ->> 'sub', '')::uuid $fn$;
       create or replace function auth.jwt() returns jsonb language sql stable as $fn$
         select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $fn$;`,
    ]);

    apply(url, TEAMS);

    // The fixture reproduces the operator's post-commit finding: every team
    // function has explicit anon EXECUTE and the trigger helper has
    // authenticated EXECUTE, even though PUBLIC was revoked.
    psql(url, [
      "-c",
      `do $$
       declare v int;
       begin
         select count(*) into v from pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.proname like 'product\\_%'
           and has_function_privilege('anon', p.oid, 'EXECUTE');
         if v <> 7 then
           raise exception 'fixture must reproduce anon EXECUTE on all seven functions, got %', v;
         end if;
         if not has_function_privilege('authenticated', 'public.product_team_memberships_guard()', 'EXECUTE') then
           raise exception 'fixture must reproduce authenticated EXECUTE on the trigger helper';
         end if;
       end $$;`,
    ]);

    apply(url, FORWARD);
    // Idempotent: a second run changes nothing and must not fail.
    apply(url, FORWARD);

    // The original ZARI-670 invariants still hold on top of the correction.
    assert.match(apply(url, TEAMS_TEST), /PRODUCT_TEAMS_TEST_PASS/);

    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAMS_FUNCTION_GRANTS_TEST_PASS/);

    // Rollback keeps the narrowed ACLs and every row.
    const teamsBefore = psql(url, ["-c", "select count(*) from public.product_teams"]);
    apply(url, ROLLBACK);
    assert.equal(psql(url, ["-c", `select has_function_privilege('anon', 'public.product_team_bootstrap()', 'EXECUTE')`]), "f");
    assert.equal(psql(url, ["-c", `select has_function_privilege('authenticated', 'public.product_team_memberships_guard()', 'EXECUTE')`]), "f");
    assert.equal(psql(url, ["-c", `select has_function_privilege('authenticated', 'public.product_team_bootstrap()', 'EXECUTE')`]), "t");
    assert.equal(psql(url, ["-c", `select has_function_privilege('service_role', 'public.product_team_bootstrap()', 'EXECUTE')`]), "t");
    assert.equal(psql(url, ["-c", "select count(*) from public.product_teams"]), teamsBefore);
  } finally {
    // Cleanup must never mask the test's own failure.
    spawnSync("psql", [url, "-X", "-q", "-c", "alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role"], { encoding: "utf8" });
    spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", migrationPath(TEAMS_ROLLBACK)], { encoding: "utf8" });
    if (createdAuthSchema) {
      spawnSync("psql", [url, "-X", "-q", "-c", "drop schema if exists auth cascade"], { encoding: "utf8" });
    }
    for (const role of roles) {
      if (!existingRoles.has(role)) {
        spawnSync("psql", [url, "-X", "-q", "-c", `drop role if exists ${role}`], { encoding: "utf8" });
      }
    }
  }
});
