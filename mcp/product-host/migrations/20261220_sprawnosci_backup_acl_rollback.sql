-- Rollback for 20261220_sprawnosci_backup_acl.sql.
--
-- Restores the captured pre-state exactly: RLS disabled (FORCE was already
-- off and is never changed) and the full table ACL for anon/authenticated.
-- `grant all` yields arwdDxtm on PostgreSQL 17 (the captured ACL has no grant
-- option). The grantor is the role running this file, so apply it as postgres.
-- Assumes no policy was added after the forward migration.

begin;

alter table public.sprawnosci_backup_20261112 disable row level security;

grant all on table public.sprawnosci_backup_20261112 to anon, authenticated;

commit;
