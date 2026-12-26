-- Rollback for the isolated ZARI-794 POC migration.
-- Test-only; dropping the two POC tables removes their POC data.

begin;

drop function if exists public.product_team_task_mutate(uuid, integer, text, text);
drop function if exists public.product_team_task_create(uuid, uuid, text, text, timestamptz, text);
drop function if exists public.product_team_activity_create(text, text);
drop table if exists public.product_team_tasks;
drop table if exists public.product_team_activities;

commit;
