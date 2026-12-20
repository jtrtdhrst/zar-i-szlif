-- Żar i Szlif — remove direct API access to the catalog backup table (ZARI-650).
--
-- The backup table is a snapshot with no source consumer, but PostgREST
-- exposes the public schema and anon/authenticated hold full table ACLs.
-- This migration enables RLS without a policy and revokes every table
-- privilege from the two API roles. service_role (BYPASSRLS) and the table
-- owner keep administrative access; no other table, role or default
-- privilege is touched.
--
-- Applied by the operator, not the agent. Preconditions, captured read-only
-- on 2026-12-20:
--   * public.sprawnosci_backup_20261112 owned by postgres, RLS off, FORCE off
--   * table ACL postgres=arwdDxtm, anon=arwdDxtm, authenticated=arwdDxtm,
--     service_role=arwdDxtm, all granted by postgres; no PUBLIC entry
--   * no column ACLs and no dependent views or functions
-- Rollback: 20261220_sprawnosci_backup_acl_rollback.sql (replays the exact ACL).

begin;

alter table public.sprawnosci_backup_20261112 enable row level security;

revoke all on table public.sprawnosci_backup_20261112 from anon, authenticated;

commit;
