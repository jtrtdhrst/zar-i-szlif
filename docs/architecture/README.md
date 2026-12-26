# Product architecture — Żar i Szlif

## Scope and evidence

This map describes Product source at [`main` `21de27177e39c5e461e595996d8550e03026c9a2`](https://github.com/jtrtdhrst/zar-i-szlif/tree/21de27177e39c5e461e595996d8550e03026c9a2). Source presence and checked-in configuration do not prove effective provider settings or a running deployment. Treat the dated observations below as source evidence; verify live configuration, release SHA and health independently.

## Ownership and source map

| Area | Source | Boundary |
| --- | --- | --- |
| Product application | `app/web/` | Static user interface, sign-in, consent and product modules. This is the current path on the cited `main`. |
| Product runtime plugin | `app/plugin/` | Separate local/runtime plugin and MCP implementation; not the Product Host or a Cloudflare Worker. |
| Product MCP Host | `mcp/product-host/` | Node/TypeScript authenticated HTTP and Streamable HTTP MCP APIs, domain services, migrations and tests. |
| Cloudflare Workers | `app/cloudflare-worker/`, `app/mcp-worker/` | Distinct Worker applications with separate Wrangler configurations and deployment targets. A Web or Host release does not release either Worker. |
| Shared UI | `registry/kompas/` | Shared tokens, components, blocks and shells consumed by the Web build. |
| Delivery inputs | `ops/coolify/`, `ops/mascot-worker/` | Product container/build configuration and the separately owned mascot Worker. |
| Other Product source | `content/`, `product/`, `www/`, `scripts/`, `tests/`, `.github/workflows/` | Product content, analytics adapters, validation, tests and repository CI. |

Product owns user-facing application behavior, product domain logic, product schema/migrations, product MCP and Workers. The Harness repository (`jtrtdhrst/harness-zar-i-szlif`) owns general-purpose platform services, platform MCPs and agent/runtime operations. Product consumes those services through their supported interfaces; this repository does not own their implementation.

[PR #288](https://github.com/jtrtdhrst/zar-i-szlif/pull/288) is an open proposal to move the Web source from `app/web/` to `panel/`. Until it is merged, `panel/` is not the current source root. Recheck `main` and the PR before editing architecture paths.

## Web, MCP and data boundaries

- Product Web is a static application. Browser-local drafts or caches are not durable Product records.
- Supabase Auth supplies Product-user identity; Supabase Postgres is the durable data store. The Product Host verifies the caller's Supabase JWT and uses that caller token for PostgREST/database operations, so RLS and server-side authorization apply. It must not trust caller-supplied identity or role, or use a service-role key to bypass RLS.
- The Product Host is distinct from the Workers: it exposes authenticated `POST /mcp` and Product HTTP APIs. The Workers have separate routes, configuration and release paths.
- Google sign-in and the optional Google connection are separate consent flows. The optional connection uses a separate Google authorization, keeps provider tokens server-side, and permits only tools enabled by configuration and the user's prior consent. Source includes Calendar and Google Tasks operations; live OAuth scopes and consent settings require authorized provider readback.

## Registration and Mautic

The owner-directed destination for registration sync is Product Host → internal Mautic MCP. At the cited source revision, Cloudflare Worker code still contains the registration bridge; the [general Worker config](../../app/cloudflare-worker/wrangler.jsonc) sets Mautic onboarding off, while the [separate bridge config](../../app/cloudflare-worker/wrangler.mautic-bridge.jsonc) enables it. These files do not establish which Worker configuration or provider settings are live. The internal-path implementation/cutover and authorized Mautic readback remain separate acceptance gates. Do not treat a PR, checked-in selector or connectivity check as proof of cutover. The intended sync is limited to confirmed registrations and contact/tag handling; it does not authorize email sends or campaign activation. See ZARI-799 and the current integration evidence before changing this flow.

## Builds, deployment inputs and evidence

- [`ops/service-build-roots.json`](../../ops/service-build-roots.json) declares source-owned builds. For Web it names `app/web/Dockerfile` with `app/web/` as context and explicit `registry/` and `ops/coolify/` named contexts. Product Host uses `mcp/product-host/` as its context. The Wrangler Worker configs select their own Worker targets.
- [`ops/coolify/product-web-watch-paths.json`](../../ops/coolify/product-web-watch-paths.json) records an observed Web build from repository-root context with `ops/coolify/Dockerfile` at source SHA `f8d24d1938cc50f250fed6851f4dbf6b32fd6ccf`. That differs from the source-owned Web build declaration; verify the active Coolify configuration before a release or build-path change.
- [`ops/coolify/product-mcp-host-watch-paths.json`](../../ops/coolify/product-mcp-host-watch-paths.json) records the Product Host context and watched inputs. [`ops/coolify/product-service-delivery.json`](../../ops/coolify/product-service-delivery.json) maps service delivery and release evidence.
- The Web watch manifest covers Web/plugin source, package inputs, selected registry files, Docker/nginx/provenance and build-smoke inputs. It does not watch `docs/`; documentation-only changes do not alter those declared Web or Host build inputs.

CI, a merged PR or a build is not deployment evidence. For a runtime change, verify the authorized target, exact merged/running SHA or immutable image digest, health, relevant authenticated and denied behavior, unaffected consumers and rollback. Distinguish source/configuration claims from planned behavior and observed live state.

## Navigation

- [Product PRD — requirements and target behavior](mention://doc/0ad8a1ee-293e-4f74-b831-23f9f3e84d50)
- [Product MCP — User Actions & Permissions](mention://doc/5ed21de0-4542-4ae2-9646-03d60bc570e4)
- [Integrations — MCP, Auth & Security Boundaries](mention://doc/c7a11197-194c-41e3-94f1-d0a9ab4311be)
- [Live State Snapshot](mention://doc/e60576d4-d0fb-48a9-aa7b-5db5ff1be134) — dated evidence, not a substitute for current readback
- [Product Host README](../../mcp/product-host/README.md)
