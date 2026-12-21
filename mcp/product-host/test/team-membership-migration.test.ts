// Contract for the operator-applied ZARI-670 Product teams migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database (it creates the Supabase auth fixture, roles and tables)
// and is skipped unless MIGRATION_TEAMS_TEST_URL is set and psql is on PATH.
// Never point it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FORWARD = "20261221_product_teams.sql";
const ROLLBACK = "20261221_product_teams_rollback.sql";
const TEST_SQL = "20261221_product_teams_test.sql";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U4 = "44444444-4444-4444-8444-444444444444";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

// SQL without comments, so documentation examples are not mistaken for code.
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

test("forward enforces one active team per user and one leader per team", () => {
  assert.match(
    forward,
    /create unique index if not exists product_team_memberships_one_active_per_user\s+on public\.product_team_memberships \(user_id\) where left_at is null;/,
  );
  assert.match(
    forward,
    /create unique index if not exists product_team_memberships_one_leader_per_team\s+on public\.product_team_memberships \(team_id\)\s+where left_at is null and role = 'druzynowy';/,
  );
  assert.match(
    forward,
    /create constraint trigger product_team_memberships_guard\s+after insert or update or delete on public\.product_team_memberships\s+deferrable initially deferred/,
  );
  // Every mutating operation serializes on the caller, invite included, so a
  // concurrent leadership transfer cannot race an authorization check.
  assert.equal(forward.match(/pg_advisory_xact_lock\(hashtext\(v_user::text\)\)/g)?.length, 4);
});

test("every function is a definer with an empty search_path", () => {
  const functions = code(forward).match(/create or replace function /g) ?? [];
  const definers = code(forward).match(/security definer/g) ?? [];
  const searchPaths = code(forward).match(/set search_path = ''/g) ?? [];
  assert.equal(functions.length, 7);
  assert.equal(definers.length, functions.length);
  assert.equal(searchPaths.length, functions.length);
});

test("authenticated gets reads only, anon and the email mirror get nothing", () => {
  const sql = code(forward);
  assert.doesNotMatch(sql, /service_role/i);
  assert.doesNotMatch(sql, /grant\s+(insert|update|delete|all)\s+on\s+table/i);
  assert.doesNotMatch(sql, /grant[^;]*on table public\.product_user_profiles/i);
  assert.match(sql, /grant select on table public\.product_teams to authenticated;/);
  assert.match(sql, /grant select on table public\.product_team_memberships to authenticated;/);
});

test("the migration never changes shared Auth or existing product tables", () => {
  const sql = code(forward);
  assert.doesNotMatch(sql, /(insert into|update|delete from|alter table)\s+auth\./i);
  assert.doesNotMatch(sql, /personal_tasks|sprawnosci/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("rollback drops exactly the created objects and touches nothing else", () => {
  const sql = code(rollback);
  assert.equal(sql.match(/drop table if exists public\./g)?.length, 5);
  assert.equal(sql.match(/drop function if exists public\./g)?.length, 7);
  assert.doesNotMatch(sql, /auth\.|personal_tasks|sprawnosci/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "normalized email collision must be rejected",
    "invite retry must return the pending invitation",
    "accept must be idempotent for the inviting team",
    "a foreign invitation must not be acceptable",
    "cross-team read must be denied by RLS",
    "a member must not read team invitations",
    "authenticated must not insert memberships",
    "leadership must not transfer to a non-member",
    "a member must not transfer leadership",
    "a leader with other members must transfer first",
    "an expired invitation must not be acceptable",
    "an emptied team must be retired",
    "a retired team must not accept members",
    "the guard must reject members in a retired team",
    "the stale address must no longer resolve",
    "a JWT without an email claim must be rejected",
    "demoting the only drużynowy must be rejected",
    "anon must not bootstrap",
    "PRODUCT_TEAMS_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_TEST_URL === undefined
    ? "MIGRATION_TEAMS_TEST_URL not set"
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

const uuidLines = (stdout: string): string[] =>
  stdout.split("\n").filter((line) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(line));

test("live teams SQL: applies, enforces, rolls back", { skip: liveSkip }, async () => {
  const url = process.env.MIGRATION_TEAMS_TEST_URL;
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
       create table if not exists auth.users (id uuid primary key);
       create or replace function auth.uid() returns uuid language sql stable as $fn$
         select nullif(coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb ->> 'sub', '')::uuid $fn$;
       create or replace function auth.jwt() returns jsonb language sql stable as $fn$
         select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $fn$;`,
    ]);

    psql(url, ["-f", migrationPath(FORWARD)]);
    psql(url, ["-f", migrationPath(TEST_SQL)]);

    // Concurrent bootstrap: two first calls for one user agree on one team.
    psql(url, ["-c", `insert into auth.users (id) values ('55555555-5555-4555-8555-555555555555') on conflict do nothing;`]);
    const claims5 = `{"sub":"55555555-5555-4555-8555-555555555555","email":"fifth@example.com"}`;
    const slowBootstrap = psqlAsync(
      url,
      `begin; ${asUser("55555555-5555-4555-8555-555555555555", "fifth@example.com")} select public.product_team_bootstrap(); select pg_sleep(2); commit;`,
    );
    await sleep(500);
    const fastBootstrap = await psqlAsync(
      url,
      `begin; ${asUser("55555555-5555-4555-8555-555555555555", "fifth@example.com")} select public.product_team_bootstrap(); commit;`,
    );
    const slowBootstrapResult = await slowBootstrap;
    assert.equal(slowBootstrapResult.status, 0, slowBootstrapResult.stderr);
    assert.equal(fastBootstrap.status, 0, fastBootstrap.stderr);
    assert.deepEqual(uuidLines(slowBootstrapResult.stdout), uuidLines(fastBootstrap.stdout));
    assert.equal(uuidLines(fastBootstrap.stdout).length, 1);
    assert.equal(
      psql(url, ["-c", `select count(*) from public.product_team_memberships where user_id = '55555555-5555-4555-8555-555555555555' and left_at is null`]),
      "1",
      `claims ${claims5}: exactly one active membership after concurrent bootstraps`,
    );

    // Concurrent leadership transfer: u4 leads, u1 and u2 are members; two
    // simultaneous transfers must leave exactly one winner and one leader.
    const invitationId = uuidLines(
      psql(url, ["-c", `${asUser(U4, "invitee@example.com")} select public.product_team_invite('member@example.com');`]),
    ).at(-1);
    assert.ok(invitationId, "invitation id");
    psql(url, ["-c", `${asUser(U2, "member@example.com")} select public.product_team_accept_invitation('${invitationId}');`]);

    const slowTransfer = psqlAsync(
      url,
      `begin; ${asUser(U4, "invitee@example.com")} select public.product_team_transfer_leadership('${U1}'); select pg_sleep(2); commit;`,
    );
    await sleep(500);
    const fastTransfer = await psqlAsync(
      url,
      `begin; ${asUser(U4, "invitee@example.com")} select public.product_team_transfer_leadership('${U2}'); commit;`,
    );
    const slowTransferResult = await slowTransfer;
    assert.equal(
      [slowTransferResult, fastTransfer].filter((result) => result.status === 0).length,
      1,
      `exactly one concurrent transfer wins: ${slowTransferResult.stderr} | ${fastTransfer.stderr}`,
    );
    assert.equal(
      psql(url, [
        "-c",
        `select count(*) from public.product_team_memberships
         where role = 'druzynowy' and left_at is null
           and team_id = (select team_id from public.product_team_memberships
                          where user_id = '${U1}' and left_at is null)`,
      ]),
      "1",
      "concurrent transfers leave exactly one drużynowy",
    );

    // Rollback preserves existing data and leaves no object behind.
    psql(url, ["-f", migrationPath(ROLLBACK)]);
    assert.equal(
      psql(url, [
        "-c",
        `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname like 'product_team%'`,
      ]),
      "0",
    );
    assert.equal(
      psql(url, ["-c", `select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'product_%'`]),
      "0",
    );
    assert.equal(psql(url, ["-c", "select count(*) from auth.users"]), "5", "auth users survive rollback");

    // The cycle is repeatable: re-apply and roll back once more.
    psql(url, ["-f", migrationPath(FORWARD)]);
    psql(url, ["-f", migrationPath(ROLLBACK)]);
  } finally {
    // Cleanup must never mask the test's own failure. The rollback is
    // best-effort so a failed run does not poison the next one.
    spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", migrationPath(ROLLBACK)], {
      encoding: "utf8",
    });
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
