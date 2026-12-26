// Contract for the TEST-only ZARI-794 activity/task migration.
// Its optional SQL run requires a loopback disposable PostgreSQL database and
// psql; never point it at a managed Product or Supabase service.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const FORWARD = "20261225_team_activities_tasks.sql";
const ROLLBACK = "20261225_team_activities_tasks_rollback.sql";
const TEST_SQL = "20261225_team_activities_tasks_test.sql";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");
const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

test("POC migration adds isolated activity and same-team task tables", () => {
  const sql = code(forward);
  assert.match(sql, /create table if not exists public\.product_team_activities/);
  assert.match(sql, /create table if not exists public\.product_team_tasks/);
  assert.match(sql, /foreign key \(team_id, activity_id\)\s+references public\.product_team_activities \(team_id, id\)/);
  assert.match(sql, /product_team_tasks_idempotency_unique/);
  assert.match(sql, /product_team_tasks_version_positive/);
  assert.match(sql, /product_team_tasks_archive_consistent/);
  assert.doesNotMatch(sql, /personal_tasks|sprawnosci|service_role/i);
});

test("all write RPCs derive identity, use a locked active leader and have a fixed search path", () => {
  const sql = code(forward);
  const functions = sql.match(/create or replace function /g) ?? [];
  assert.equal(functions.length, 3);
  assert.equal(sql.match(/security definer/g)?.length, functions.length);
  assert.equal(sql.match(/set search_path = ''/g)?.length, functions.length);
  assert.equal(sql.match(/where m\.user_id = v_user and m\.role = 'druzynowy'/g)?.length, 2);
  assert.match(sql, /m\.team_id = v_team and m\.user_id = p_assignee_id and m\.left_at is null\s+for update/);
  assert.doesNotMatch(sql, /p_user|p_team|p_role/i);
});

test("RLS exposes only same-team activities and leader/assignee tasks; API writes go through RPCs", () => {
  const sql = code(forward);
  const normalized = sql.replace(/\s+/g, " ");
  assert.match(sql, /team_id = public\.product_current_team_id\(\)/);
  assert.match(sql, /public\.product_is_team_leader\(\) or assignee_id = auth\.uid\(\)/);
  assert.match(sql, /revoke all on table public\.product_team_activities from anon, authenticated/);
  assert.match(sql, /revoke all on table public\.product_team_tasks from anon, authenticated/);
  assert.match(sql, /grant select on table public\.product_team_activities to authenticated/);
  assert.match(sql, /grant select on table public\.product_team_tasks to authenticated/);
  for (const fn of [
    "product_team_activity_create(text, text)",
    "product_team_task_create(uuid, uuid, text, text, timestamptz, text)",
    "product_team_task_mutate(uuid, integer, text, text)",
  ]) {
    assert.match(normalized, new RegExp(`revoke all on function public\\.${fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+from public, anon, authenticated`));
    assert.match(normalized, new RegExp(`grant execute on function public\\.${fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+to authenticated`));
  }
  assert.doesNotMatch(sql, /grant\s+(insert|update|delete|all)\s+on table/i);
});

test("rollback removes only the POC RPCs and tables", () => {
  const sql = code(rollback);
  assert.equal(sql.match(/drop function if exists public\./g)?.length, 3);
  assert.equal(sql.match(/drop table if exists public\./g)?.length, 2);
  assert.match(sql, /drop table if exists public\.product_team_tasks/);
  assert.match(sql, /drop table if exists public\.product_team_activities/);
  assert.doesNotMatch(sql, /auth\.|product_teams|personal_tasks|sprawnosci/i);
});

test("SQL fixture includes the allowed and denied assignment, RLS, version and retry cases", () => {
  for (const needle of [
    "leader must create a team activity",
    "duplicate create must return the first task",
    "blank task title must be denied",
    "cross-team activity must be denied",
    "foreign-team assignment must be denied",
    "inactive-member assignment must be denied",
    "same-team member must read the activity",
    "foreign team must not read the activity",
    "assignee must read the task",
    "stale version must be rejected",
    "foreign team must not read the task",
    "authenticated must not update tasks directly",
    "missing caller identity must be rejected",
    "anon must not call activity RPC",
    "PRODUCT_TEAM_ACTIVITIES_TASKS_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
});

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAM_TASKS_DISPOSABLE_URL === undefined
    ? "MIGRATION_TEAM_TASKS_DISPOSABLE_URL not set"
    : hasPsql
      ? false
      : "psql not on PATH";

function psql(url: string, sql: string): string {
  const result = spawnSync(
    "psql",
    [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql],
    { encoding: "utf8" },
  );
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

function isLoopbackPostgresUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      ["localhost", "127.0.0.1", "::1"].includes(url.hostname.replace(/^\[|\]$/g, ""))
    );
  } catch {
    return false;
  }
}

test("disposable SQL runner refuses non-loopback or non-PostgreSQL URLs", () => {
  assert.equal(isLoopbackPostgresUrl("postgresql://user:pass@localhost:5432/test"), true);
  assert.equal(isLoopbackPostgresUrl("postgres://user:pass@127.0.0.1:5432/test"), true);
  assert.equal(isLoopbackPostgresUrl("postgres://user:pass@[::1]:5432/test"), true);
  assert.equal(isLoopbackPostgresUrl("postgres://user:pass@db.example.test:5432/test"), false);
  assert.equal(isLoopbackPostgresUrl("postgres://user:pass@pwuhthdrkft0lt8zqjzgz0hd.supabase.co/test"), false);
  assert.equal(isLoopbackPostgresUrl("host=localhost dbname=test"), false);
});

test("disposable SQL: apply, exercise RLS and rollback without changing the team baseline", { skip: liveSkip }, () => {
  const url = process.env.MIGRATION_TEAM_TASKS_DISPOSABLE_URL;
  assert.ok(url);
  assert.ok(
    isLoopbackPostgresUrl(url),
    "MIGRATION_TEAM_TASKS_DISPOSABLE_URL must target a loopback PostgreSQL instance",
  );

  const existingPoc = psql(
    url,
    `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname in ('product_team_activities','product_team_tasks')`,
  );
  const existingTeams = psql(
    url,
    `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname in ('product_teams','product_team_memberships','product_user_profiles',
                         'product_team_invitations','product_team_events')`,
  );
  const existingAuth = psql(url, "select count(*) from pg_namespace where nspname = 'auth'");
  assert.equal(existingPoc, "0", "requires a fresh disposable database with no POC objects");
  assert.equal(existingTeams, "0", "requires a fresh disposable database with no team objects");
  assert.equal(existingAuth, "0", "requires a fresh disposable database without Auth fixtures");

  const roles = ["anon", "authenticated"];
  const existingRoles = new Set(
    psql(url, "select rolname from pg_roles where rolname in ('anon','authenticated')").split("\n"),
  );
  try {
    psql(
      url,
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'anon') then execute 'create role anon nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'create role authenticated nologin'; end if;
       end $$;
       create schema auth;
       create table auth.users (id uuid primary key);
       create or replace function auth.uid() returns uuid language sql stable as $fn$
         select nullif(coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb ->> 'sub', '')::uuid $fn$;
       create or replace function auth.jwt() returns jsonb language sql stable as $fn$
         select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $fn$;
       grant usage on schema auth to authenticated;
       grant execute on function auth.uid() to authenticated;
       grant execute on function auth.jwt() to authenticated;`,
    );
    apply(url, TEAMS);
    apply(url, FORWARD);
    apply(url, FORWARD);
    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAM_ACTIVITIES_TASKS_TEST_PASS/);

    for (const fn of [
      "public.product_team_activity_create(text,text)",
      "public.product_team_task_create(uuid,uuid,text,text,timestamp with time zone,text)",
      "public.product_team_task_mutate(uuid,integer,text,text)",
    ]) {
      assert.equal(psql(url, `select has_function_privilege('anon','${fn}','EXECUTE')`), "f");
      assert.equal(psql(url, `select has_function_privilege('authenticated','${fn}','EXECUTE')`), "t");
    }
    assert.equal(
      psql(url, "select relrowsecurity from pg_class where oid='public.product_team_tasks'::regclass"),
      "t",
    );
    assert.equal(psql(url, "select has_table_privilege('authenticated','public.product_team_tasks','select')"), "t");
    assert.equal(psql(url, "select has_table_privilege('authenticated','public.product_team_tasks','insert')"), "f");

    apply(url, ROLLBACK);
    assert.equal(
      psql(
        url,
        `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname='public' and c.relname in ('product_team_activities','product_team_tasks')`,
      ),
      "0",
    );
    assert.equal(
      psql(
        url,
        `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname='public' and c.relname in ('product_teams','product_team_memberships')`,
      ),
      "2",
      "POC rollback must preserve the existing team model",
    );
  } finally {
    spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", migrationPath(ROLLBACK)], {
      encoding: "utf8",
    });
    spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", migrationPath(TEAMS_ROLLBACK)], {
      encoding: "utf8",
    });
    spawnSync("psql", [url, "-X", "-q", "-c", "drop schema if exists auth cascade"], {
      encoding: "utf8",
    });
    for (const role of roles) {
      if (!existingRoles.has(role)) {
        spawnSync("psql", [url, "-X", "-q", "-c", `drop role if exists ${role}`], {
          encoding: "utf8",
        });
      }
    }
  }
});
