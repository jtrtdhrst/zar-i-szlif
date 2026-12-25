# Product MCP — Żar i Szlif

Ten katalog jest **jedynym** miejscem na kod MCP **specyficzny dla aplikacji Żar i Szlif**: karty zbiórek, plany, zadania, stopnie i sprawności oraz autoryzowane operacje na danych produktu.

Nie umieszczaj tu ogólnych serwerów/integracji MCP do Ubuntu, Mautic, Emailens, Paperclip, Coolify, ComfyUI, Plasmic, Qdrant, Supabase, Playwright czy Hermes Gateway. Ich kanoniczne źródło: `miloszspyrka-code/harness-zar-i-szlif`.

`posthog.server.mjs` jest opcjonalnym modułem analityki, **nie** implementacją całego serwera MCP. Nie włączaj zbierania danych wejściowych narzędzi, tokenów, promptów ani danych dzieci.

## Żar i Szlif Product Host MCP — current contract

At Product main `43d00890f50aaee962d9c1ba027e90c1e077fe81` (2026-12-24), the
application-specific host exposes exactly four MCP tools: `list_sprawnosci` and
`get_sprawnosc` read the catalog; `list_tasks` and `manage_task` list or mutate only the
authenticated caller's `public.personal_tasks`. The host forwards the caller's verified
Supabase bearer token to PostgREST, where RLS applies. See
[`mcp/product-host/README.md`](product-host/README.md) for schemas and source/migration
evidence.

The established four-tool contract above has no team-owned task, task-assignment tool, or
activity-task relation. The source-only gated POC below is separate. Its read-only
`sprawnosci` catalog is not a team activity/task relation. Product Web localStorage
task/activity drafts are a separate client-side feature. Optional Google Tasks writes are a
separate external integration, not team assignment or one of these four MCP tools.

ZARI-794 adds a **source-level, TEST-only POC** with `create_team_activity`,
`get_team_activity`, `create_team_task`, `list_team_tasks`, `get_team_task` and
`manage_team_task`. Its separate UUID-backed activity/task model is implemented in
`mcp/product-host/migrations/20261225_team_activities_tasks.sql` with a matching rollback.
The tools are disabled by default and require both `MCP_TEAM_TASKS_POC_ENABLED=true` and
`MCP_ENVIRONMENT=test`. The migration has not been applied or independently read back on the
TEST service, and no authenticated MCP-to-PostgREST POC flow is verified. These source
additions do not change the production contract above; do not infer production DDL or live
POC behavior.
