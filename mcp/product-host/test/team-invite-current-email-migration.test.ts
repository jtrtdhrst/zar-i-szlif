// Contract for the operator-applied ZARI-690 invite-by-current-email migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database (it creates the Supabase auth fixture and the
// anon/authenticated roles) and is skipped unless
// MIGRATION_TEAMS_INVITE_EMAIL_TEST_URL is set and psql is on PATH. Never point
// it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const CONFIRMED_EMAIL = "20261221_product_teams_confirmed_email.sql";
const CONFIRMED_EMAIL_ROLLBACK = "20261221_product_teams_confirmed_email_rollback.sql";
const FORWARD = "20261221_product_teams_invite_current_email.sql";
const ROLLBACK = "20261221_product_teams_invite_current_email_rollback.sql";
const TEST_SQL = "20261221_product_teams_invite_current_email_test.sql";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

// SQL without comments, so documentation examples are not mistaken for code.
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

test("forward replaces only product_team_invite", () => {
  const sql = code(forward);
  assert.equal(sql.match(/create or replace function /g)?.length, 1);
  assert.match(sql, /create or replace function public\.product_team_invite\(p_email text\) returns uuid/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = ''/);
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\(v_user::text\)\)/);
  assert.doesNotMatch(sql, /email_normalized/);
  assert.doesNotMatch(sql, /auth\.jwt\(\)/);
  assert.doesNotMatch(sql, /(insert into|update|delete from|alter table)\s+auth\./i);
  assert.doesNotMatch(sql, /create table|alter table|create policy|drop policy/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("forward resolves the current confirmed Auth email and rejects ambiguity", () => {
  const sql = code(forward);
  assert.match(sql, /from public\.product_user_profiles p\s+join auth\.users u on u\.id = p\.user_id/);
  assert.match(sql, /lower\(btrim\(u\.email\)\) = v_email/);
  assert.match(sql, /u\.email_confirmed_at is not null/);
  // Ambiguity is decided before a single invitee is picked.
  const count = sql.indexOf("select count(*) into v_matches");
  const ambiguous = sql.indexOf("if v_matches > 1");
  const pick = sql.indexOf("select p\.user_id into v_invitee");
  assert.ok(count > 0 && ambiguous > count && pick > ambiguous);
  assert.match(sql, /using errcode = '21000'/);
  // The existing authorization and idempotency stay in place.
  assert.match(sql, /only the drużynowy may invite/);
  assert.match(sql, /on conflict \(team_id, invitee_id\) where accepted_at is null and revoked_at is null/);
});

test("forward keeps anon out of the function", () => {
  const sql = code(forward);
  assert.match(sql, /revoke all on function public\.product_team_invite\(text\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_invite\(text\) to authenticated;/);
  assert.doesNotMatch(sql, /grant[^;]*to (anon|public)/);
});

test("rollback restores the mirror lookup and keeps the narrowed grants", () => {
  const sql = code(rollback);
  assert.match(sql, /create or replace function public\.product_team_invite\(p_email text\)/);
  assert.match(sql, /where p\.email_normalized = v_email/);
  assert.doesNotMatch(sql, /auth\.users/);
  assert.match(sql, /revoke all on function public\.product_team_invite\(text\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_invite\(text\) to authenticated;/);
  assert.doesNotMatch(sql, /drop table|delete from|truncate/i);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "the current address must resolve",
    "invite retry must return the pending invitation",
    "a retry must not duplicate the invitation",
    "the mirror must still hold the old address until the invitee bootstraps",
    "the old address must not resolve before the next bootstrap",
    "the new address must resolve before the next bootstrap",
    "the invitation must keep the stable invitee UUID",
    "inviting must not write the email mirror of another user",
    "the mirror must follow auth.users after the bootstrap",
    "the old address must not resolve after the next bootstrap",
    "the new address must still resolve after the next bootstrap",
    "an unconfirmed address must not resolve",
    "a deleted identity must not resolve",
    "a user without a Product profile must not resolve",
    "an ambiguous address must be rejected",
    "an ambiguous address must not create an invitation",
    "the existing invitation must survive the ambiguity",
    "a leader must not invite themselves",
    "a member must not invite",
    "the email mirror must not be readable",
    "anon must not invite",
    "PRODUCT_TEAMS_INVITE_CURRENT_EMAIL_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
  // The real auth.users rejects a second non-SSO row with the same address.
  assert.ok(testSql.includes("is_sso_user = true"), "the synthetic duplicate must be an SSO identity");
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_INVITE_EMAIL_TEST_URL === undefined
    ? "MIGRATION_TEAMS_INVITE_EMAIL_TEST_URL not set"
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

const count = (url: string, table: string): string =>
  psql(url, ["-c", `select count(*) from public.${table}`]);

test("live invite-email SQL: applies, resolves, rolls back preserving data", { skip: liveSkip }, () => {
  const url = process.env.MIGRATION_TEAMS_INVITE_EMAIL_TEST_URL;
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
    // The Supabase auth surface the migrations and the fixture rely on.
    psql(url, [
      "-c",
      `create schema if not exists auth;
       create table if not exists auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, is_sso_user boolean not null default false);
       create unique index if not exists users_email_partial_key on auth.users (email) where is_sso_user = false;
       create or replace function auth.uid() returns uuid language sql stable as $fn$
         select nullif(coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb ->> 'sub', '')::uuid $fn$;
       create or replace function auth.jwt() returns jsonb language sql stable as $fn$
         select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $fn$;`,
    ]);

    apply(url, TEAMS);
    // ZARI-685 must apply first: it owns the confirmed-email bootstrap.
    apply(url, CONFIRMED_EMAIL);
    apply(url, FORWARD);
    apply(url, FORWARD); // idempotent replacement

    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAMS_INVITE_CURRENT_EMAIL_TEST_PASS/);

    // The function keeps authenticated-only EXECUTE.
    assert.equal(
      psql(url, ["-c", "select has_function_privilege('anon', 'public.product_team_invite(text)', 'EXECUTE')"]),
      "f",
    );
    assert.equal(
      psql(url, ["-c", "select has_function_privilege('authenticated', 'public.product_team_invite(text)', 'EXECUTE')"]),
      "t",
    );
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%auth.users%'"]),
      "t",
    );

    // Rollback preserves every row and restores the previous definition.
    const users = psql(url, ["-c", "select count(*) from auth.users"]);
    const teams = count(url, "product_teams");
    const memberships = count(url, "product_team_memberships");
    const profiles = count(url, "product_user_profiles");
    const invitations = count(url, "product_team_invitations");
    const events = count(url, "product_team_events");
    apply(url, ROLLBACK);
    assert.equal(psql(url, ["-c", "select count(*) from auth.users"]), users, "auth users must survive the rollback");
    assert.equal(count(url, "product_teams"), teams, "teams must survive the rollback");
    assert.equal(count(url, "product_team_memberships"), memberships, "memberships must survive the rollback");
    assert.equal(count(url, "product_user_profiles"), profiles, "the email mirror must survive the rollback");
    assert.equal(count(url, "product_team_invitations"), invitations, "invitations must survive the rollback");
    assert.equal(count(url, "product_team_events"), events, "team events must survive the rollback");
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%email_normalized%'"]),
      "t",
    );

    // The forward migration can be applied again after the rollback.
    apply(url, FORWARD);
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%auth.users%'"]),
      "t",
    );
  } finally {
    // Cleanup must never mask the test's own failure.
    for (const name of [ROLLBACK, CONFIRMED_EMAIL_ROLLBACK, TEAMS_ROLLBACK]) {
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
