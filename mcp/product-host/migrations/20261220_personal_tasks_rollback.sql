-- Rollback for 20261220_personal_tasks.sql.
--
-- Drops only what the forward migration created: both triggers, their
-- functions and the two tables (the audit table first because it references
-- personal_tasks). Policies, indexes and grants go with the tables.

drop trigger if exists personal_tasks_audit on public.personal_tasks;
drop trigger if exists personal_tasks_touch on public.personal_tasks;
drop function if exists public.personal_tasks_audit();
drop function if exists public.personal_tasks_touch();

drop table if exists public.personal_task_events;
drop table if exists public.personal_tasks;
