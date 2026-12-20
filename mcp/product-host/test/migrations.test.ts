// Contract for the operator-applied ZARI-650 backup-table migration.
//
// The static checks always run. The ACL behaviour test needs a disposable
// PostgreSQL database (it creates tables and may create/drop the anon,
// authenticated and service_role roles) and is skipped unless
// MIGRATION_ACL_TEST_URL is set and psql is on PATH. Never point it at
// production: it creates public.sprawnosci_backup_20261112.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TABLE = "public.sprawnosci_backup_20261112";
const FORWARD = "20261220_sprawnosci_backup_acl.sql";
const ROLLBACK = "20261220_sprawnosci_backup_acl_rollback.sql";

const migrationPath = (name: string): string =>
  fileURLToPath(new URL(`../migrations/${name}`, import.meta.url));
const read = (name: string): string => readFileSync(migrationPath(name), "utf8");

// Statements without comments, normalized to single spaces.
function statements(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => statement !== "");
}

test("forward migration only hardens the backup table", () => {
  assert.deepEqual(statements(read(FORWARD)), [
    "begin",
    `alter table ${TABLE} enable row level security`,
    `revoke all on table ${TABLE} from anon, authenticated`,
    "commit",
  ]);
});

test("rollback replays exactly the captured ACL and RLS state", () => {
  assert.deepEqual(statements(read(ROLLBACK)), [
    "begin",
    `alter table ${TABLE} disable row level security`,
    `grant all on table ${TABLE} to anon, authenticated`,
    "commit",
  ]);
});

test("forward never grants, forces RLS or changes defaults", () => {
  const sql = statements(read(FORWARD)).join("; ");
  assert.doesNotMatch(sql, /\bgrant\b/i);
  assert.doesNotMatch(sql, /force row level security/i);
  assert.doesNotMatch(sql, /alter default privileges/i);
});

const hasPsql = spawnSync("psql", ["--version"], { encoding: "utf8" }).status === 0;
const liveSkip =
  process.env.MIGRATION_ACL_TEST_URL === undefined
    ? "MIGRATION_ACL_TEST_URL not set"
    : hasPsql
      ? false
      : "psql not on PATH";

function psql(url: string, sql: string): string {
  // -q drops command tags (BEGIN/GRANT/SET/ROLLBACK), so a multi-statement
  // call returns only query rows.
  const result = spawnSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function apply(url: string, name: string): void {
  const result = spawnSync(
    "psql",
    [url, "-X", "-v", "ON_ERROR_STOP=1", "-q", "-f", migrationPath(name)],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
}

// Normalized ACL: grantor>grantee=privilege[*], sorted, so array order cannot
// hide a difference.
const acl = (url: string): string =>
  psql(
    url,
    `select coalesce(string_agg(entry, ',' order by entry), '') from (
       select a.grantor::regrole::text || '>' || a.grantee::regrole::text || '=' || a.privilege_type || case when a.is_grantable then '*' else '' end as entry
       from pg_class c, aclexplode(c.relacl) a where c.oid = '${TABLE}'::regclass
     ) entries`,
  );

test("live ACL: forward denies API roles, keeps admin, rollback restores", { skip: liveSkip }, () => {
  const url = process.env.MIGRATION_ACL_TEST_URL;
  assert.ok(url);
  const roles = ["anon", "authenticated", "service_role"];
  const existing = new Set(
    psql(url, `select rolname from pg_roles where rolname in ('anon','authenticated','service_role')`).split("\n"),
  );
  try {
    psql(
      url,
      `do $$ begin
         if not exists (select 1 from pg_roles where rolname = 'anon') then execute 'create role anon nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'create role authenticated nologin'; end if;
         if not exists (select 1 from pg_roles where rolname = 'service_role') then execute 'create role service_role nologin bypassrls'; end if;
       end $$;
       create table ${TABLE} (id integer);
       insert into ${TABLE} values (1);
       grant all on table ${TABLE} to anon, authenticated, service_role;`,
    );
    const before = acl(url);

    apply(url, FORWARD);

    assert.equal(psql(url, `select relrowsecurity from pg_class where oid = '${TABLE}'::regclass`), "t");
    const privileges = ["select", "insert", "update", "delete", "truncate", "references", "trigger"];
    if (psql(url, "select current_setting('server_version_num')::int >= 170000") === "t") {
      privileges.push("maintain");
    }
    for (const role of ["anon", "authenticated"]) {
      for (const privilege of privileges) {
        assert.equal(
          psql(url, `select has_table_privilege('${role}', '${TABLE}', '${privilege}')`),
          "f",
          `${role} must not keep ${privilege}`,
        );
      }
    }
    assert.equal(psql(url, `select has_table_privilege('service_role', '${TABLE}', 'select')`), "t");
    assert.equal(psql(url, `select count(*) from ${TABLE}`), "1", "owner access must be preserved");
    // No policy: even a re-added grant yields no rows to anon.
    assert.equal(
      psql(
        url,
        `begin; grant select on table ${TABLE} to anon; set local role anon; select count(*) from ${TABLE}; rollback;`,
      ),
      "0",
    );

    apply(url, ROLLBACK);

    assert.equal(acl(url), before);
    assert.equal(psql(url, `select relrowsecurity from pg_class where oid = '${TABLE}'::regclass`), "f");
    assert.equal(psql(url, `select has_table_privilege('anon', '${TABLE}', 'select')`), "t");
  } finally {
    psql(url, `drop table if exists ${TABLE}`);
    for (const role of roles) {
      if (!existing.has(role)) psql(url, `drop role if exists ${role}`);
    }
  }
});
