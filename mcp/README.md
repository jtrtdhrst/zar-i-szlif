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
user-owned connection. They are not team assignment. The Product Host still exposes no
team-owned task, task-assignment tool, or activity-task relation. Its read-only `sprawnosci`
catalog is not a team activity/task relation. Product Web localStorage task/activity drafts
are a separate client-side feature.

The team-activity/assigned-task work in ZARI-794 is a **test-only POC proposal**, not current
behavior or a live schema/tool contract. Do not infer implementation or live authenticated
POC evidence from this documentation.
