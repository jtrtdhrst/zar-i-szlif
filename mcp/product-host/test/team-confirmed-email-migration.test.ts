// Contract for the operator-applied ZARI-685 confirmed-email migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database (it creates the Supabase auth fixture and the
// anon/authenticated roles) and is skipped unless
// MIGRATION_TEAMS_CONFIRMED_EMAIL_TEST_URL is set and psql is on PATH. Never
// point it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const FORWARD = "20261221_product_teams_confirmed_email.sql";
const ROLLBACK = "20261221_product_teams_confirmed_email_rollback.sql";
const TEST_SQL = "20261221_product_teams_confirmed_email_test.sql";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

// SQL without comments, so documentation examples are not mistaken for code.
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

test("forward replaces only the two team functions", () => {
  const sql = code(forward);
  assert.equal(sql.match(/create or replace function /g)?.length, 2);
  assert.match(sql, /create or replace function public\.product_team_bootstrap\(\) returns uuid/);
  assert.match(sql, /create or replace function public\.product_team_invite\(p_email text\) returns uuid/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = ''/);
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\(v_user::text\)\)/);
  assert.match(sql, /from auth\.users u\s+where u\.id = v_user/);
  assert.match(sql, /u\.email_confirmed_at/);
  assert.doesNotMatch(sql, /auth\.jwt\(\)/);
  assert.doesNotMatch(sql, /(insert into|update|delete from|alter table)\s+auth\./i);
  assert.doesNotMatch(sql, /create table|alter table|create policy|drop policy/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("forward rejects unconfirmed and stale identities before writing", () => {
  const sql = code(forward);
  // Confirmation is checked before the mirror upsert and the lock.
  const confirmedAt = sql.indexOf("if v_confirmed is null");
  const mirror = sql.indexOf("insert into public.product_user_profiles");
  assert.ok(confirmedAt > 0 && mirror > confirmedAt);
  assert.match(sql, /if not found then\s+raise exception 'authentication required' using errcode = '42501'/);
  assert.match(sql, /using errcode = '22023'/);
  // Invite ambiguity is rejected before any invitation row is written.
  const ambiguous = sql.indexOf("if v_matches > 1");
  const inviteInsert = sql.indexOf("insert into public.product_team_invitations");
  assert.ok(ambiguous > 0 && inviteInsert > ambiguous);
  assert.match(sql, /join public\.product_user_profiles p on p\.user_id = u\.id/);
  assert.match(sql, /using errcode = '23505'/);
  // The idempotent membership path is unchanged.
  assert.match(sql, /where m\.user_id = v_user and m\.left_at is null/);
  assert.match(sql, /on conflict \(user_id\) do update/);
});

test("forward keeps anon out of both functions", () => {
  const sql = code(forward);
  assert.match(sql, /revoke all on function public\.product_team_bootstrap\(\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_bootstrap\(\) to authenticated;/);
  assert.match(sql, /revoke all on function public\.product_team_invite\(text\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_invite\(text\) to authenticated;/);
  assert.doesNotMatch(sql, /grant[^;]*to (anon|public)/);
});

test("rollback restores the previous definitions and keeps the narrowed grants", () => {
  const sql = code(rollback);
  assert.match(sql, /create or replace function public\.product_team_bootstrap\(\)/);
  assert.match(sql, /auth\.jwt\(\) ->> 'email'/);
  assert.match(sql, /create or replace function public\.product_team_invite\(p_email text\)/);
  assert.match(sql, /from public\.product_user_profiles p\s+where p\.email_normalized = v_email/);
  assert.match(sql, /revoke all on function public\.product_team_bootstrap\(\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_bootstrap\(\) to authenticated;/);
  assert.match(sql, /revoke all on function public\.product_team_invite\(text\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_invite\(text\) to authenticated;/);
  assert.doesNotMatch(sql, /drop table|delete from|truncate/i);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "the mirror must follow auth.users, not the JWT claim",
    "an unconfirmed email must be rejected",
    "a missing auth.users email must be rejected",
    "a malformed email must be rejected",
    "a rejected bootstrap must not write the email mirror",
    "a rejected bootstrap must not create a membership",
    "a token for a deleted identity must be rejected",
    "the mirror must follow the changed auth.users email",
    "the stale address must no longer resolve",
    "the current address must resolve",
    "the stale mirror address must not resolve before bootstrap",
    "the current Auth address must resolve before bootstrap",
    "the stale mirror address must not resolve after bootstrap",
    "the current Auth address must still resolve after bootstrap",
    "an ambiguous normalized address must be rejected",
    "an existing member must keep their team",
    "an existing member must keep exactly one active membership",
    "normalized email collision must be rejected",
    "a colliding bootstrap must not create a team",
    "anon must not bootstrap",
    "PRODUCT_TEAMS_CONFIRMED_EMAIL_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_CONFIRMED_EMAIL_TEST_URL === undefined
    ? "MIGRATION_TEAMS_CONFIRMED_EMAIL_TEST_URL not set"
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

function psqlAsync(url: string, sql: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (status) => resolve({ status, stdout: stdout.trim(), stderr }));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const asUser = (sub: string, email: string): string =>
  `select set_config('role','authenticated',true); select set_config('request.jwt.claims','{"sub":"${sub}","email":"${email}"}',true);`;

const count = (url: string, table: string): string =>
  psql(url, ["-c", `select count(*) from public.${table}`]);

test("live confirmed-email SQL: applies, enforces, rolls back preserving data", { skip: liveSkip }, async () => {
  const url = process.env.MIGRATION_TEAMS_CONFIRMED_EMAIL_TEST_URL;
  assert.ok(url);

  const roles = ["anon", "authenticated"];
  const existingRoles = new Set(
    psql(url, ["-c", `select rolname from pg_roles where rolname in ('anon','authenticated')`]).split("\n"),
  );
  const createdAuthSchema =
    psql(url, ["-c", "select count(*) from pg_namespace where nspname = 'auth'"]) === "0";

  try {
    psql(url, [
      "-c",
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'anon') then execute 'create role anon nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'create role authenticated nologin'; end if;
       end $$;`,
    ]);
    // The Supabase auth surface the migration and the fixture rely on.
    psql(url, [
      "-c",
      `create schema if not exists auth;
       create table if not exists auth.users (id uuid primary key, email text, email_confirmed_at timestamptz);
       create or replace function auth.uid() returns uuid language sql stable as $fn$
         select nullif(coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb ->> 'sub', '')::uuid $fn$;
       create or replace function auth.jwt() returns jsonb language sql stable as $fn$
         select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $fn$;`,
    ]);

    apply(url, TEAMS);
    apply(url, FORWARD);
    apply(url, FORWARD); // idempotent replacement

    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAMS_CONFIRMED_EMAIL_TEST_PASS/);

    // Concurrent bootstrap: two first calls for one confirmed user agree.
    psql(url, [
      "-c",
      `insert into auth.users (id, email, email_confirmed_at)
       values ('55555555-5555-4555-8555-555555555555', 'fifth@example.com', now()) on conflict (id) do
       update set email = excluded.email, email_confirmed_at = excluded.email_confirmed_at;`,
    ]);
    const slowBootstrap = psqlAsync(
      url,
      `begin; ${asUser("55555555-5555-4555-8555-555555555555", "fifth@example.com")} select public.product_team_bootstrap(); select pg_sleep(2); commit;`,
    );
    await sleep(500);
    const fastBootstrap = await psqlAsync(
      url,
      `begin; ${asUser("55555555-5555-4555-8555-555555555555", "fifth@example.com")} select public.product_team_bootstrap(); commit;`,
    );
    const slowResult = await slowBootstrap;
    assert.equal(slowResult.status, 0, slowResult.stderr);
    assert.equal(fastBootstrap.status, 0, fastBootstrap.stderr);
    assert.equal(slowResult.stdout, fastBootstrap.stdout, "concurrent bootstraps must agree on one team");
    assert.equal(
      psql(url, ["-c", `select count(*) from public.product_team_memberships where user_id = '55555555-5555-4555-8555-555555555555' and left_at is null`]),
      "1",
      "exactly one active membership after concurrent bootstraps",
    );

    // Rollback preserves every row and restores the previous definition.
    const users = psql(url, ["-c", "select count(*) from auth.users"]);
    const teams = count(url, "product_teams");
    const memberships = count(url, "product_team_memberships");
    const profiles = count(url, "product_user_profiles");
    const invitations = count(url, "product_team_invitations");
    apply(url, ROLLBACK);
    assert.equal(psql(url, ["-c", "select count(*) from auth.users"]), users, "auth users must survive the rollback");
    assert.equal(count(url, "product_teams"), teams, "teams must survive the rollback");
    assert.equal(count(url, "product_team_memberships"), memberships, "memberships must survive the rollback");
    assert.equal(count(url, "product_user_profiles"), profiles, "the email mirror must survive the rollback");
    assert.equal(count(url, "product_team_invitations"), invitations, "invitations must survive the rollback");
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_bootstrap()'::regprocedure) like '%auth.jwt()%'"]),
      "t",
    );
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%p.email_normalized = v_email%'"]),
      "t",
    );

    // The forward migration can be applied again after the rollback.
    apply(url, FORWARD);
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_bootstrap()'::regprocedure) like '%email_confirmed_at%'"]),
      "t",
    );
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%join public.product_user_profiles p on p.user_id = u.id%'"]),
      "t",
    );
  } finally {
    // Cleanup must never mask the test's own failure.
    for (const name of [ROLLBACK, TEAMS_ROLLBACK]) {
      spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", migrationPath(name)], {
        encoding: "utf8",
      });
    }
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
