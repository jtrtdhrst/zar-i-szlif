// Contract for the operator-owned OAuth resource-audience hook proposal.
//
// The static checks always run. The SQL behaviour test needs a disposable
// PostgreSQL database named `postgres` (the rollback resets database settings
// on it) and is skipped unless MIGRATION_HOOK_TEST_URL is set and psql is on
// PATH. Never point it at the live Supabase database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = "../migrations/proposals/";
const FORWARD = "20261220_oauth_mcp_resource_audience_hook.sql";
const ROLLBACK = "20261220_oauth_mcp_resource_audience_hook_rollback.sql";
const TEST_SQL = "20261220_oauth_mcp_resource_audience_hook_test.sql";

const path = (name: string): string => fileURLToPath(new URL(`${DIR}${name}`, import.meta.url));
const read = (name: string): string => readFileSync(path(name), "utf8");

const forward = read(FORWARD);
const rollback = read(ROLLBACK);
const testSql = read(TEST_SQL);

test("forward hook only appends the resource for approved clients", () => {
  // SQL without comments, so documentation examples are not mistaken for code.
  const code = forward.replace(/--.*$/gm, "");
  // The only audience write appends, so `authenticated` keeps its first place.
  const writes = [...code.matchAll(/jsonb_set\([^;]*\)/gs)].map((match) => match[0].replace(/\s+/g, " "));
  assert.deepEqual(writes, [
    "jsonb_set(event, '{claims,aud}', to_jsonb(audience || resource_audience))",
  ]);
  assert.match(code, /if not client_id = any \(approved_client_ids\) then\s+return event;/);
  assert.match(code, /if claims is null or client_id is null or client_id = ''/);
  assert.match(code, /resource_audience = any \(audience\) then\s+return event;/);
  // Settings are read, never written, by the hook.
  assert.doesNotMatch(code, /alter database|set_config|current_setting\([^)]*\)\s*:=/i);
});

test("forward hook is executable only by the Auth server", () => {
  assert.match(
    forward,
    /grant execute on function public\.product_mcp_access_token_hook\(jsonb\) to supabase_auth_admin;/,
  );
  assert.match(
    forward,
    /revoke execute on function public\.product_mcp_access_token_hook\(jsonb\) from public, anon, authenticated;/,
  );
});

test("rollback removes the function and both activation settings", () => {
  assert.match(rollback, /revoke execute on function public\.product_mcp_access_token_hook\(jsonb\) from supabase_auth_admin;/);
  assert.match(rollback, /drop function if exists public\.product_mcp_access_token_hook\(jsonb\);/);
  assert.match(rollback, /alter database postgres reset product\.mcp_oauth_client_ids;/);
  assert.match(rollback, /alter database postgres reset product\.mcp_resource_audience;/);
});

test("isolated SQL test covers sessions, refresh and negative binding", () => {
  for (const needle of [
    "string aud: expected [authenticated, resource]",
    "array aud: unexpected",
    "refresh/idempotency",
    "unapproved client was modified",
    "first-party session was modified",
    "token without aud was modified",
    "hook must be a no-op without activation settings",
  ]) {
    assert.ok(testSql.includes(needle), `missing case: ${needle}`);
  }
  // The issuer is preserved for the Product Host issuer pin.
  assert.match(testSql, /output -> 'claims' ->> 'iss' <> base_claims ->> 'iss'/);
});

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_HOOK_TEST_URL === undefined
    ? "MIGRATION_HOOK_TEST_URL not set"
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

test("live hook SQL: applies, passes, rolls back", { skip: liveSkip }, () => {
  const url = process.env.MIGRATION_HOOK_TEST_URL;
  assert.ok(url);
  const roles = ["anon", "authenticated", "supabase_auth_admin"];
  const existing = new Set(
    psql(url, ["-c", `select rolname from pg_roles where rolname in ('anon','authenticated','supabase_auth_admin')`]).split("\n"),
  );
  try {
    psql(url, [
      "-c",
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'anon') then execute 'create role anon nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'create role authenticated nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then execute 'create role supabase_auth_admin nologin'; end if;
       end $$;`,
    ]);
    psql(url, ["-f", path(FORWARD)]);
    psql(url, ["-f", path(TEST_SQL)]);
    psql(url, ["-f", path(ROLLBACK)]);
    assert.equal(
      psql(url, ["-c", "select count(*) from pg_proc where proname = 'product_mcp_access_token_hook'"]),
      "0",
    );
    assert.equal(
      psql(url, ["-c", "select count(*) from pg_db_role_setting where setconfig::text like '%product.mcp_%'"]),
      "0",
    );
  } finally {
    psql(url, ["-c", "drop function if exists public.product_mcp_access_token_hook(jsonb)"]);
    for (const role of roles) {
      if (!existing.has(role)) psql(url, ["-c", `drop role if exists ${role}`]);
    }
  }
});
