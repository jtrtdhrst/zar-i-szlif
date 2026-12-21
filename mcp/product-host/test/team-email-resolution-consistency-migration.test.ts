// Contract for the operator-applied ZARI-691 consistent email-resolution
// migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database (it creates the Supabase auth fixture and the
// anon/authenticated roles) and is skipped unless
// MIGRATION_TEAMS_EMAIL_RESOLUTION_TEST_URL is set and psql is on PATH. Never
// point it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const CONFIRMED_EMAIL = "20261221_product_teams_confirmed_email.sql";
const CONFIRMED_EMAIL_ROLLBACK = "20261221_product_teams_confirmed_email_rollback.sql";
const INVITE_CURRENT_EMAIL = "20261221_product_teams_invite_current_email.sql";
const INVITE_CURRENT_EMAIL_ROLLBACK = "20261221_product_teams_invite_current_email_rollback.sql";
const FORWARD = "20261221_product_teams_email_resolution_consistency.sql";
const ROLLBACK = "20261221_product_teams_email_resolution_consistency_rollback.sql";
const TEST_SQL = "20261221_product_teams_email_resolution_consistency_test.sql";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

// SQL without comments, so documentation examples are not mistaken for code.
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

test("forward replaces only the two email-resolving functions", () => {
  const sql = code(forward);
  assert.equal(sql.match(/create or replace function /g)?.length, 2);
  assert.match(sql, /create or replace function public\.product_team_bootstrap\(\) returns uuid/);
  assert.match(sql, /create or replace function public\.product_team_invite\(p_email text\) returns uuid/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = ''/);
  assert.doesNotMatch(sql, /auth\.jwt\(\)/);
  assert.doesNotMatch(sql, /(insert into|update|delete from|alter table)\s+auth\./i);
  assert.doesNotMatch(sql, /create table|alter table|create policy|drop policy/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("bootstrap acquires the per-user lock before reading the authoritative email", () => {
  const sql = code(forward);
  const lock = sql.indexOf("pg_advisory_xact_lock(hashtext(v_user::text))");
  const authRead = sql.indexOf("from auth.users u");
  assert.ok(lock > 0, "the per-user lock must stay");
  assert.ok(authRead > lock, `the lock (${lock}) must precede the auth read (${authRead})`);
});

test("invite resolves the match count and the UUID in one statement", () => {
  const sql = code(forward);
  // One statement produces both values; no second statement can see a newer snapshot.
  assert.match(sql, /select count\(\*\), \(array_agg\(p\.user_id\)\)\[1\]\s+into v_matches, v_invitee/);
  assert.doesNotMatch(sql, /select count\(\*\) into v_matches/);
  assert.doesNotMatch(sql, /select p\.user_id into v_invitee/);
  const resolve = sql.indexOf("into v_matches, v_invitee");
  const ambiguous = sql.indexOf("if v_matches > 1");
  const absent = sql.indexOf("if v_matches = 0");
  assert.ok(resolve > 0 && ambiguous > resolve && absent > ambiguous);
  assert.match(sql, /using errcode = '21000'/);
  assert.match(sql, /using errcode = '22023'/);
  // The existing authorization and idempotency stay in place.
  assert.match(sql, /only the drużynowy may invite/);
  assert.match(sql, /on conflict \(team_id, invitee_id\) where accepted_at is null and revoked_at is null/);
});

test("forward keeps anon out of both functions", () => {
  const sql = code(forward);
  for (const fn of ["public\\.product_team_bootstrap\\(\\)", "public\\.product_team_invite\\(text\\)"]) {
    assert.match(sql, new RegExp(`revoke all on function ${fn} from public, anon, authenticated;`));
    assert.match(sql, new RegExp(`grant execute on function ${fn} to authenticated;`));
  }
  assert.doesNotMatch(sql, /grant[^;]*to (anon|public)/);
});

test("rollback restores both previous definitions and keeps the grants", () => {
  const sql = code(rollback);
  assert.equal(sql.match(/create or replace function /g)?.length, 2);
  const lock = sql.indexOf("pg_advisory_xact_lock(hashtext(v_user::text))");
  const authRead = sql.indexOf("from auth.users u");
  assert.ok(authRead > 0 && lock > authRead, "rollback must restore read-before-lock");
  assert.match(sql, /select count\(\*\) into v_matches/);
  assert.match(sql, /select p\.user_id into v_invitee/);
  assert.match(sql, /revoke all on function public\.product_team_bootstrap\(\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_bootstrap\(\) to authenticated;/);
  assert.match(sql, /revoke all on function public\.product_team_invite\(text\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.product_team_invite\(text\) to authenticated;/);
  assert.doesNotMatch(sql, /drop table|delete from|truncate/i);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "the current address must resolve",
    "invite retry must return the pending invitation",
    "a retry must not duplicate the invitation",
    "the invitation must store the stable invitee UUID",
    "the old address must not resolve before the next bootstrap",
    "the mirror must follow auth.users after the bootstrap",
    "bootstrap must stay idempotent",
    "the old address must not resolve after the next bootstrap",
    "the new address must still return the pending invitation",
    "an ambiguous address must be rejected",
    "an ambiguous address must not create an invitation",
    "an unconfirmed address must not resolve",
    "PRODUCT_TEAMS_EMAIL_RESOLUTION_CONSISTENCY_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
  // The real auth.users rejects a second non-SSO row with the same address.
  assert.ok(testSql.includes("is_sso_user = true"), "the synthetic duplicate must be an SSO identity");
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_EMAIL_RESOLUTION_TEST_URL === undefined
    ? "MIGRATION_TEAMS_EMAIL_RESOLUTION_TEST_URL not set"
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

// Gate helper: a session-local function embedded in an auth.users view sleeps
// once, so a competing transaction can commit exactly while a statement that
// scans auth.users is running.
const GATE_BASE = "auth_users_base";

test("live email-resolution SQL: applies, serializes concurrent changes, rolls back preserving data", { skip: liveSkip }, async () => {
  const url = process.env.MIGRATION_TEAMS_EMAIL_RESOLUTION_TEST_URL;
  assert.ok(url);

  const roles = ["anon", "authenticated"];
  const existingRoles = new Set(
    psql(url, ["-c", `select rolname from pg_roles where rolname in ('anon','authenticated')`]).split("\n"),
  );
  const createdAuthSchema =
    psql(url, ["-c", "select count(*) from pg_namespace where nspname = 'auth'"]) === "0";
  let authUsersSwapped = false;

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
    // ZARI-685 and ZARI-690 must apply first: they own the current definitions.
    apply(url, CONFIRMED_EMAIL);
    apply(url, INVITE_CURRENT_EMAIL);
    apply(url, FORWARD);
    apply(url, FORWARD); // idempotent replacement

    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAMS_EMAIL_RESOLUTION_CONSISTENCY_TEST_PASS/);

    // Both functions keep authenticated-only EXECUTE.
    for (const fn of ["public.product_team_bootstrap()", "public.product_team_invite(text)"]) {
      assert.equal(psql(url, ["-c", `select has_function_privilege('anon', '${fn}', 'EXECUTE')`]), "f");
      assert.equal(psql(url, ["-c", `select has_function_privilege('authenticated', '${fn}', 'EXECUTE')`]), "t");
    }

    // Concurrent bootstrap and email change: the later lock holder must read
    // the committed address, never refresh the mirror with an older one.
    const U = "99999999-9999-4999-8999-999999999999";
    psql(url, [
      "-c",
      `insert into auth.users (id, email, email_confirmed_at)
       values ('${U}', 'before@example.com', now()) on conflict (id) do
       update set email = excluded.email, email_confirmed_at = excluded.email_confirmed_at;`,
    ]);
    psql(url, ["-c", `${asUser(U, "before@example.com")} select public.product_team_bootstrap();`]);

    const holder = psqlAsync(
      url,
      `begin;
       select pg_advisory_xact_lock(hashtext('${U}'));
       update auth.users set email = 'after@example.com' where id = '${U}';
       select pg_sleep(4);
       commit;`,
    );
    // The holder keeps the per-user lock for four seconds, so the bootstrap
    // below necessarily starts while the lock is held.
    await sleep(1000);
    const bootstrapper = await psqlAsync(
      url,
      `${asUser(U, "after@example.com")} select public.product_team_bootstrap();`,
    );
    const holderResult = await holder;
    assert.equal(holderResult.status, 0, holderResult.stderr);
    assert.equal(bootstrapper.status, 0, bootstrapper.stderr);
    assert.equal(
      psql(url, ["-c", `select email_normalized from public.product_user_profiles where user_id = '${U}'`]),
      "after@example.com",
      "a later lock holder must not write an address read before the lock",
    );

    // Concurrent invite and email change: count and UUID come from one
    // snapshot, so a change committed during resolution cannot break the call.
    const L = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const I = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    psql(url, [
      "-c",
      `insert into auth.users (id, email, email_confirmed_at) values
         ('${L}', 'leader2@example.com', now()),
         ('${I}', 'invitee2@example.com', now())
       on conflict (id) do update set email = excluded.email, email_confirmed_at = excluded.email_confirmed_at;`,
    ]);
    psql(url, ["-c", `${asUser(L, "leader2@example.com")} select public.product_team_bootstrap();`]);
    psql(url, ["-c", `${asUser(I, "invitee2@example.com")} select public.product_team_bootstrap();`]);

    psql(url, [
      "-c",
      `alter table auth.users rename to ${GATE_BASE};
       create function public.zari691_gate() returns boolean language plpgsql as $g$
       begin
         if current_setting('zari691.gated', true) is distinct from 'on' then
           perform set_config('zari691.gated', 'on', false);
           perform pg_sleep(5);
         end if;
         return true;
       end $g$;
       create view auth.users as
         select id, email, email_confirmed_at from auth.${GATE_BASE} where public.zari691_gate();`,
    ]);
    authUsersSwapped = true;

    const inviteCall = psqlAsync(
      url,
      `${asUser(L, "leader2@example.com")} select public.product_team_invite('invitee2@example.com');`,
    );
    // Wait (from a fresh session) until the gated resolution is running, then
    // commit the competing email change inside its five-second pause.
    for (let attempt = 0; ; attempt++) {
      const gated = psql(url, [
        "-c",
        "select count(*) from pg_stat_activity where pid <> pg_backend_pid() and wait_event = 'PgSleep' and query like '%product_team_invite%'",
      ]);
      if (gated !== "0") break;
      assert.ok(attempt < 100, "the invitation must reach the gated resolution");
      await sleep(50);
    }
    const changer = psqlAsync(
      url,
      `begin;
       update auth.${GATE_BASE} set email = 'invitee2-renamed@example.com' where id = '${I}';
       commit;`,
    );
    const inviteResult = await inviteCall;
    const changerResult = await changer;
    assert.equal(changerResult.status, 0, changerResult.stderr);
    assert.equal(inviteResult.status, 0, inviteResult.stderr);
    assert.equal(
      psql(url, [
        "-c",
        `select invitee_id from public.product_team_invitations
         where team_id = (select team_id from public.product_team_memberships
                          where user_id = '${L}' and left_at is null)
           and accepted_at is null and revoked_at is null`,
      ]),
      I,
      "the invitation must keep the UUID resolved from its snapshot",
    );

    psql(url, [
      "-c",
      `drop view auth.users;
       alter table auth.${GATE_BASE} rename to users;
       drop function public.zari691_gate();`,
    ]);
    authUsersSwapped = false;

    // Rollback preserves every row and restores the previous definitions.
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
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_bootstrap()'::regprocedure) like '%array_agg%'"]),
      "f",
    );
    assert.equal(
      psql(url, [
        "-c",
        `select strpos(pg_get_functiondef('public.product_team_bootstrap()'::regprocedure), 'from auth.users')
              < strpos(pg_get_functiondef('public.product_team_bootstrap()'::regprocedure), 'pg_advisory_xact_lock')`,
      ]),
      "t",
      "the rollback restores the read-before-lock definition",
    );
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%select count(*) into v_matches%'"]),
      "t",
      "the rollback restores the two-statement lookup",
    );

    // The forward migration can be applied again after the rollback.
    apply(url, FORWARD);
    assert.equal(
      psql(url, ["-c", "select pg_get_functiondef('public.product_team_invite(text)'::regprocedure) like '%array_agg%'"]),
      "t",
    );
  } finally {
    // Cleanup must never mask the test's own failure.
    if (authUsersSwapped) {
      spawnSync("psql", [url, "-X", "-q", "-c", `drop view if exists auth.users;`], { encoding: "utf8" });
      spawnSync("psql", [url, "-X", "-q", "-c", `alter table auth.${GATE_BASE} rename to users;`], { encoding: "utf8" });
      spawnSync("psql", [url, "-X", "-q", "-c", `drop function if exists public.zari691_gate();`], { encoding: "utf8" });
    }
    for (const name of [ROLLBACK, INVITE_CURRENT_EMAIL_ROLLBACK, CONFIRMED_EMAIL_ROLLBACK, TEAMS_ROLLBACK]) {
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
