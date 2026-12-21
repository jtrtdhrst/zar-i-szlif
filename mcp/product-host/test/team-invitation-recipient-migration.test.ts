// Contract for the operator-applied ZARI-682 invitation-recipient policy
// migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database (it creates the Supabase auth fixture and the
// anon/authenticated roles) and is skipped unless
// MIGRATION_TEAMS_INVITATION_TEST_URL is set and psql is on PATH. Never point
// it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const FORWARD = "20261221_product_teams_invitation_recipient.sql";
const ROLLBACK = "20261221_product_teams_invitation_recipient_rollback.sql";
const TEST_SQL = "20261221_product_teams_invitation_recipient_test.sql";

const U1 = "11111111-1111-4111-8111-111111111111";
const U3 = "33333333-3333-4333-8333-333333333333";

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

test("forward adds only the invitee policy next to the leader policy", () => {
  assert.deepEqual(statements(forward), [
    "begin",
    "drop policy if exists product_team_invitations_select_invitee on public.product_team_invitations",
    "create policy product_team_invitations_select_invitee on public.product_team_invitations for select to authenticated using (invitee_id = auth.uid())",
    "commit",
  ]);
});

test("forward keeps the leader policy, grants and shared defaults unchanged", () => {
  const sql = code(forward);
  assert.doesNotMatch(sql, /select_leader/i);
  assert.doesNotMatch(sql, /\bgrant\b/i);
  assert.doesNotMatch(sql, /\brevoke\b/i);
  assert.doesNotMatch(sql, /alter table/i);
  assert.doesNotMatch(sql, /alter default privileges/i);
  assert.doesNotMatch(sql, /(insert into|update|delete from)/i);
  assert.doesNotMatch(sql, /auth\.users/i);
});

test("rollback drops only the invitee policy and preserves data", () => {
  assert.deepEqual(statements(rollback), [
    "begin",
    "drop policy if exists product_team_invitations_select_invitee on public.product_team_invitations",
    "commit",
  ]);
  assert.match(rollback, /leader policy/i);
  assert.match(rollback, /20261221_product_teams_rollback\.sql/);
  assert.doesNotMatch(rollback, /drop table|delete from/i);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "the recipient must see exactly their two invitations",
    "the recipient must not see another person''s invitation",
    "the second recipient must see exactly their two invitations",
    "an unrelated user must see no invitations",
    "the druzynowy must see the two team invitations",
    "the druzynowy must not see another team''s invitations",
    "an expired invitation must stay visible to its recipient",
    "an expired invitation must not be acceptable",
    "accept retry must be idempotent",
    "an already used invitation must be rejected",
    "every active team must keep exactly one druzynowy",
    "the leader policy must be unchanged",
    "the invitee policy must compare invitee_id with auth.uid()",
    "authenticated must stay select-only on invitations",
    "authenticated must not update invitations",
    "authenticated must not insert invitations",
    "anon must not read invitations",
    "PRODUCT_TEAMS_INVITATION_RECIPIENT_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_INVITATION_TEST_URL === undefined
    ? "MIGRATION_TEAMS_INVITATION_TEST_URL not set"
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

const asUser = (sub: string, email: string): string =>
  `select set_config('role','authenticated',true); select set_config('request.jwt.claims','{"sub":"${sub}","email":"${email}"}',true);`;

const lastLine = (stdout: string): string => stdout.split("\n").at(-1) ?? "";

test("live invitations SQL: applies twice, enforces, rolls back preserving data", { skip: liveSkip }, () => {
  const url = process.env.MIGRATION_TEAMS_INVITATION_TEST_URL;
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

    apply(url, TEAMS);

    // Idempotent: the policy is dropped and recreated, a second run changes nothing.
    apply(url, FORWARD);
    apply(url, FORWARD);

    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAMS_INVITATION_RECIPIENT_TEST_PASS/);

    // Rollback keeps the leader policy and every row.
    const invitations = psql(url, ["-c", "select count(*) from public.product_team_invitations"]);
    apply(url, ROLLBACK);
    assert.equal(psql(url, ["-c", "select count(*) from public.product_team_invitations"]), invitations);
    assert.equal(
      psql(url, ["-c", "select count(*) from pg_policies where schemaname = 'public' and tablename = 'product_team_invitations' and policyname = 'product_team_invitations_select_leader'"]),
      "1",
    );
    assert.equal(
      psql(url, ["-c", "select count(*) from pg_policies where schemaname = 'public' and tablename = 'product_team_invitations' and policyname = 'product_team_invitations_select_invitee'"]),
      "0",
    );

    // The recipient loses the rows; the leader keeps them.
    assert.equal(
      lastLine(psql(url, ["-c", `${asUser(U3, "third@example.com")} select count(*) from public.product_team_invitations;`])),
      "0",
    );
    assert.ok(
      Number(
        lastLine(psql(url, ["-c", `${asUser(U1, "leader@example.com")} select count(*) from public.product_team_invitations;`])),
      ) > 0,
    );

    // The policy can be reapplied after rollback.
    apply(url, FORWARD);
    assert.equal(
      lastLine(psql(url, ["-c", `${asUser(U3, "third@example.com")} select count(*) from public.product_team_invitations;`])),
      "2",
    );
  } finally {
    // Cleanup must never mask the test's own failure.
    spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", migrationPath(TEAMS_ROLLBACK)], {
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
