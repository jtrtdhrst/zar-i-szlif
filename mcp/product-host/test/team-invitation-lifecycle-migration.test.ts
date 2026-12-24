// Contract for the operator-applied ZARI-773 invitation lifecycle migration.
//
// The static checks always run. The behaviour test needs a disposable
// PostgreSQL database (it creates the Supabase auth fixture and the
// anon/authenticated roles) and is skipped unless
// MIGRATION_TEAMS_INVITATION_LIFECYCLE_TEST_URL is set and psql is on PATH.
// Never point it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEAMS = "20261221_product_teams.sql";
const TEAMS_ROLLBACK = "20261221_product_teams_rollback.sql";
const INVITATION_RECIPIENT = "20261221_product_teams_invitation_recipient.sql";
const CONFIRMED_EMAIL = "20261221_product_teams_confirmed_email.sql";
const CONFIRMED_EMAIL_ROLLBACK = "20261221_product_teams_confirmed_email_rollback.sql";
const INVITE_CURRENT_EMAIL = "20261221_product_teams_invite_current_email.sql";
const INVITE_CURRENT_EMAIL_ROLLBACK = "20261221_product_teams_invite_current_email_rollback.sql";
const EMAIL_RESOLUTION = "20261221_product_teams_email_resolution_consistency.sql";
const EMAIL_RESOLUTION_ROLLBACK = "20261221_product_teams_email_resolution_consistency_rollback.sql";
const FORWARD = "20261224_product_teams_invitation_lifecycle.sql";
const ROLLBACK = "20261224_product_teams_invitation_lifecycle_rollback.sql";
const TEST_SQL = "20261224_product_teams_invitation_lifecycle_test.sql";

const U1 = "11111111-1111-4111-8111-111111111111";
const U6 = "66666666-6666-4666-8666-666666666666";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

// SQL without comments, so documentation examples are not mistaken for code.
const code = (sql: string): string => sql.replace(/--.*$/gm, "");

test("forward adds only the two lifecycle functions as definers", () => {
  const sql = code(forward);
  assert.equal(sql.match(/create or replace function /g)?.length, 2);
  assert.match(sql, /create or replace function public\.product_team_revoke_invitation\(p_invitation_id uuid\)/);
  assert.match(sql, /create or replace function public\.product_team_resend_invitation\(p_invitation_id uuid\)/);
  assert.equal(sql.match(/security definer/g)?.length, 2);
  assert.equal(sql.match(/set search_path = ''/g)?.length, 2);
  assert.equal(sql.match(/pg_advisory_xact_lock\(hashtext\(v_user::text\)\)/g)?.length, 2);
  assert.equal(sql.match(/for update;/g)?.length, 4);
  assert.doesNotMatch(sql, /(insert into|update|delete from|alter table)\s+auth\./i);
  assert.doesNotMatch(sql, /create table|alter table|create policy|drop policy|drop table/i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("both functions authorize the invitation's own active leader only", () => {
  const sql = code(forward);
  // Caller identity never comes from an argument.
  assert.doesNotMatch(sql, /p_user|p_team|p_role/i);
  assert.match(sql, /where m\.user_id = v_user and m\.role = 'druzynowy' and m\.left_at is null/);
  // Foreign team ids resolve to the same not-found outcome as unknown ids.
  assert.match(sql, /where i\.id = p_invitation_id and i\.team_id = v_team/);
  assert.equal(sql.match(/raise exception 'invitation not found' using errcode = 'P0002'/g)?.length, 4);
  assert.match(sql, /only the drużynowy may revoke invitations/);
  assert.match(sql, /only the drużynowy may resend invitations/);
});

test("revoke and resend enforce the terminal states and idempotency", () => {
  const sql = code(forward);
  // Accepted invitations are terminal for both actions.
  assert.match(sql, /if v_inv\.accepted_at is not null then\s+raise exception 'invitation has already been used' using errcode = '22023';/g);
  // Revoking an already revoked row returns its timestamp without another write.
  assert.match(sql, /if v_inv\.revoked_at is not null then\s+return v_inv\.revoked_at;/);
  // Resend refuses revoked and retired-team invitations.
  assert.match(sql, /if v_inv\.revoked_at is not null then\s+raise exception 'invitation is no longer valid' using errcode = '22023';/);
  assert.match(sql, /the team is no longer active/);
  // Resend extends the same row; it never inserts a duplicate.
  assert.match(sql, /update public\.product_team_invitations\s+set expires_at = now\(\) \+ interval '14 days'\s+where id = v_inv\.id/);
  assert.doesNotMatch(sql, /insert into public\.product_team_invitations/i);
});

test("forward keeps anon out and table writes in definer functions only", () => {
  const sql = code(forward);
  for (const fn of [
    "public.product_team_revoke_invitation(uuid)",
    "public.product_team_resend_invitation(uuid)",
  ]) {
    assert.match(sql, new RegExp(`revoke all on function ${fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} from public, anon, authenticated;`));
    assert.match(sql, new RegExp(`grant execute on function ${fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} to authenticated;`));
  }
  assert.doesNotMatch(sql, /grant[^;]*to (anon|public)/);
  assert.doesNotMatch(sql, /grant[^;]*\bon table\b/i);
});

test("rollback drops only the two lifecycle functions", () => {
  const sql = code(rollback);
  assert.equal(sql.match(/drop function if exists public\./g)?.length, 2);
  assert.match(sql, /drop function if exists public\.product_team_resend_invitation\(uuid\);/);
  assert.match(sql, /drop function if exists public\.product_team_revoke_invitation\(uuid\);/);
  assert.doesNotMatch(sql, /drop table|delete from|truncate|auth\./i);
  assert.match(sql.trimStart(), /^begin;/);
  assert.match(sql, /commit;\s*$/);
});

test("fixture test covers the required positive and negative paths", () => {
  for (const needle of [
    "only the druzynowy may revoke invitations",
    "only the druzynowy may resend invitations",
    "a foreign invitation must not be revocable",
    "a foreign invitation must not be resendable",
    "an unknown invitation must not be revocable",
    "authenticated must not update invitations directly",
    "anon must not revoke",
    "anon must not resend",
    "revoke retry must return the same timestamp",
    "a revoked invitation must not be acceptable",
    "a revoked invitation must not be resent",
    "a revoked invitation must not be duplicated on re-invite",
    "an accepted invitation must not be revoked",
    "an accepted invitation must not be resent",
    "an expired invitation must not be acceptable before resend",
    "resend must extend expiry at least 13 days ahead",
    "resend retry must not shorten expiry",
    "resend must keep one invitation row",
    "resend must not change the invitation identity or creation time",
    "resend must make the invitation acceptable again",
    "a retired team invitation must not be resent",
    "PRODUCT_TEAMS_INVITATION_LIFECYCLE_TEST_PASS",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
});

// Live behaviour -----------------------------------------------------------

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_TEAMS_INVITATION_LIFECYCLE_TEST_URL === undefined
    ? "MIGRATION_TEAMS_INVITATION_LIFECYCLE_TEST_URL not set"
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

function apply(url: string, name: string, extra: string[] = []): string {
  const result = spawnSync(
    "psql",
    [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", ...extra, "-f", migrationPath(name)],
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

test("live invitation lifecycle SQL: applies, races, rolls back preserving data", { skip: liveSkip }, async () => {
  const url = process.env.MIGRATION_TEAMS_INVITATION_LIFECYCLE_TEST_URL;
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
    apply(url, INVITATION_RECIPIENT);
    apply(url, CONFIRMED_EMAIL);
    apply(url, INVITE_CURRENT_EMAIL);
    apply(url, EMAIL_RESOLUTION);
    apply(url, FORWARD);
    apply(url, FORWARD); // idempotent replacement

    assert.match(apply(url, TEST_SQL), /PRODUCT_TEAMS_INVITATION_LIFECYCLE_TEST_PASS/);

    // Both functions keep authenticated-only EXECUTE.
    for (const fn of [
      "public.product_team_revoke_invitation(uuid)",
      "public.product_team_resend_invitation(uuid)",
    ]) {
      assert.equal(psql(url, ["-c", `select has_function_privilege('anon', '${fn}', 'EXECUTE')`]), "f");
      assert.equal(psql(url, ["-c", `select has_function_privilege('authenticated', '${fn}', 'EXECUTE')`]), "t");
    }

    // Concurrent revoke/accept: one wins, the other fails closed.
    psql(url, [
      "-c",
      `insert into auth.users (id, email, email_confirmed_at)
       values ('${U6}', 'sixth@example.com', now()) on conflict (id) do nothing;`,
    ]);
    psql(url, [
      "-c",
      `begin; ${asUser(U6, "sixth@example.com")} select public.product_team_bootstrap(); commit;`,
    ]);
    const invitationId = psql(url, [
      "-c",
      `${asUser(U1, "leader@example.com")} select public.product_team_invite('sixth@example.com');`,
    ])
      .split("\n")
      .filter((line) => /^[0-9a-f-]{36}$/.test(line))
      .at(-1);
    assert.ok(invitationId, "invitation id for the race");

    const slowRevoke = psqlAsync(
      url,
      `begin; ${asUser(U1, "leader@example.com")} select public.product_team_revoke_invitation('${invitationId}'); select pg_sleep(2); commit;`,
    );
    await sleep(500);
    const fastAccept = await psqlAsync(
      url,
      `begin; ${asUser(U6, "sixth@example.com")} select public.product_team_accept_invitation('${invitationId}'); commit;`,
    );
    const slowRevokeResult = await slowRevoke;
    assert.equal(
      [slowRevokeResult, fastAccept].filter((result) => result.status === 0).length,
      1,
      `exactly one concurrent revoke/accept wins: ${slowRevokeResult.stderr} | ${fastAccept.stderr}`,
    );
    const outcome = psql(url, [
      "-c",
      `select case
         when revoked_at is not null and accepted_at is null then 'revoked'
         when accepted_at is not null and revoked_at is null then 'accepted'
         else 'invalid'
       end
       from public.product_team_invitations where id = '${invitationId}'`,
    ]);
    assert.equal(
      outcome,
      slowRevokeResult.status === 0 ? "revoked" : "accepted",
      "the committed invitation state must match the winning operation",
    );
    assert.equal(
      psql(url, [
        "-c",
        `select count(*) from public.product_team_memberships
         where user_id = '${U6}' and left_at is null`,
      ]),
      "1",
      "u6 keeps exactly one active membership after the race",
    );

    // Rollback drops only the two functions and preserves every row.
    const before = ["product_teams", "product_team_memberships", "product_user_profiles", "product_team_invitations", "product_team_events"].map(
      (table) => count(url, table),
    );
    apply(url, ROLLBACK);
    const after = ["product_teams", "product_team_memberships", "product_user_profiles", "product_team_invitations", "product_team_events"].map(
      (table) => count(url, table),
    );
    assert.deepEqual(after, before, "rollback must preserve all team rows");
    assert.equal(
      psql(url, [
        "-c",
        `select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname in ('product_team_revoke_invitation','product_team_resend_invitation')`,
      ]),
      "0",
    );

    // Re-applying after rollback works.
    apply(url, FORWARD);
    assert.equal(
      psql(url, [
        "-c",
        `select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname in ('product_team_revoke_invitation','product_team_resend_invitation')`,
      ]),
      "2",
    );
  } finally {
    for (const name of [
      ROLLBACK,
      EMAIL_RESOLUTION_ROLLBACK,
      INVITE_CURRENT_EMAIL_ROLLBACK,
      CONFIRMED_EMAIL_ROLLBACK,
      TEAMS_ROLLBACK,
    ]) {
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
