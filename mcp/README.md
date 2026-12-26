# Product MCP — Żar i Szlif

Ten katalog jest **jedynym** miejscem na kod MCP **specyficzny dla aplikacji Żar i Szlif**: karty zbiórek, plany, zadania, stopnie i sprawności oraz autoryzowane operacje na danych produktu.

Nie umieszczaj tu ogólnych serwerów/integracji MCP do Ubuntu, Mautic, Emailens, Paperclip, Coolify, ComfyUI, Plasmic, Qdrant, Supabase, Playwright czy Hermes Gateway. Ich kanoniczne źródło: `miloszspyrka-code/harness-zar-i-szlif`.

`posthog.server.mjs` jest opcjonalnym modułem analityki, **nie** implementacją całego serwera MCP. Nie włączaj zbierania danych wejściowych narzędzi, tokenów, promptów ani danych dzieci.

## Żar i Szlif Product Host MCP — current contract

At Product main `43d00890f50aaee962d9c1ba027e90c1e077fe81` (2026-12-24), the host exposed
four MCP tools. ZARI-774 adds a team overview and invitation actions, plus an optional
Google integration status and Calendar/Tasks write tools when that integration is configured.
`list_sprawnosci` and `get_sprawnosc` read the catalog; `list_tasks` and `manage_task` remain
limited to the authenticated caller's `public.personal_tasks`. The host forwards the caller's
verified Supabase bearer token to PostgREST, where RLS applies. See
[`mcp/product-host/README.md`](product-host/README.md) for schemas and source/migration
evidence.

Team reads and invitation changes rely on caller-token RLS and authenticated database
functions; no request can select a team or user, and invitation actions do not send email.
Google write tools never accept provider tokens and require a previously authorized,
user-owned connection. They are not team assignment. The established tools do not provide
team-owned tasks or an activity-task relation. Its read-only `sprawnosci`
catalog is not a team activity/task relation. Product Web localStorage task/activity drafts
are a separate client-side feature.
Optional Google Tasks writes are a separate external integration, not team assignment.

ZARI-794 adds a **source-level, TEST-only POC** with `create_team_activity`,
`get_team_activity`, `create_team_task`, `list_team_tasks`, `get_team_task` and
`manage_team_task`. Its separate UUID-backed activity/task model is implemented in
`mcp/product-host/migrations/20261225_team_activities_tasks.sql` with a matching rollback.
The tools are disabled by default and require both `MCP_TEAM_TASKS_POC_ENABLED=true` and
`MCP_ENVIRONMENT=test`. Migration/schema and authenticated MCP-to-PostgREST flows passed
independent TEST acceptance on source SHA `7627ba3b09ec131d68a5ab4b0fc53dd9e8be10ca`.
Local Product Host typecheck, build and tests also pass after integrating ZARI-774. Live TEST
acceptance has not been repeated on this integrated head and a fresh CTO review is pending.
This POC does not change the production contract above; no production DDL or deployment is
authorized.
