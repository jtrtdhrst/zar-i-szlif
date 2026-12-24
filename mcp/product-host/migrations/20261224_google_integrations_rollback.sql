-- Rollback for 20261224_google_integrations.sql.
--
-- Drops only what the forward migration created: both triggers, their
-- functions, and the two tables (writes first because it references
-- google_integrations). Policies, indexes and grants go with the tables.

drop trigger if exists google_integration_writes_touch on public.google_integration_writes;
drop trigger if exists google_integrations_touch on public.google_integrations;
drop function if exists public.google_integration_writes_touch();
drop function if exists public.google_integrations_touch();

drop table if exists public.google_integration_writes;
drop table if exists public.google_integrations;
