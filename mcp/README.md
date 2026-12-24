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

The Product team membership and invitation model is server-backed, but it is not a team-task
API: Product Host exposes no team-owned task, task-assignment tool, or activity-task
relation. Its read-only `sprawnosci` catalog is not a team activity/task relation. Product
Web localStorage task/activity drafts are a separate client-side feature. Optional Google
Tasks writes are a separate external integration, not team assignment or one of these four
MCP tools.

The team-activity/assigned-task work in ZARI-794 is a **test-only POC proposal**, not current
behavior or a live schema/tool contract. Do not infer implementation or live authenticated
POC evidence from this documentation.
