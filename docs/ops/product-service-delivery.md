# Product service delivery paths

Date: 2026-12-17. Scope: `jtrtdhrst/zar-i-szlif` Product services.

The machine-readable contract is `ops/coolify/product-service-delivery.json`; build contexts remain in `ops/service-build-roots.json`. Each Coolify resource has one role: production delivery, a non-production candidate/canary, or no role. An image publish is not a production promotion.

| Service | Production resource | Declared delivery | Evidence status |
| --- | --- | --- | --- |
| Product Web | `k0vwdsjazxguvgmh4qixjgxn` | Coolify Git watch paths (`ops/coolify/product-web-watch-paths.json`) | Public release readback verified; UUID owner-declared |
| Product Mascot Worker | `e8rnh91jkim7cladg7lqdmfu` | Coolify Git watch paths | **UNVERIFIED**; private resource |
| Product MCP Host | `z4ikllc2j5zvhjr2tyloovmg` (current image) | OCI image **BLOCKED**; native Git candidate `xevk2uwgf7lgbnflyvwkaoqp` is the intended path, cutover not performed | Public health only; SHA/digest/consumer unverified |

`xevk2uwgf7lgbnflyvwkaoqp` is the private native Git main-push candidate for Product MCP Host and the intended production delivery path after a COO-verified cutover; it is not production before that receipt. `cs847jiwtuq5rlm8ntjeohgf` is the Product Web image canary and is never a production delivery path.

## MCP Host promotion blocker

`.github/workflows/product-host-oci.yml` builds the owned Dockerfile and publishes `ghcr.io/jtrtdhrst/zar-i-szlif-product-host:sha-<main SHA>` with a verified immutable digest. It does not update the image-backed Coolify resource `z4ikllc2j5zvhjr2tyloovmg`, and this repository has no authorized exact-target promotion mechanism.

- **Owner:** COO.
- **Re-entry:** COO verifies `z4ikllc2j5zvhjr2tyloovmg` is the production consumer and provides a supported exact-digest promotion with rollback through the existing release controls, **or** COO verifies the native Git candidate and completes the cutover receipt below. Do not add a second publisher, scheduler or token.
- **Rollback consequence:** if the UUID is wrong, promotion, cutover or rollback would affect the wrong target. Keep the current production revision untouched until verified.

## MCP Host native Git cutover contract

`xevk2uwgf7lgbnflyvwkaoqp` is the owner-declared Coolify GitHub App application for Product MCP Host: branch `main`, base directory `/mcp/product-host`, Dockerfile `/Dockerfile`, auto-deploy on. The repository-side watch contract is `ops/coolify/product-mcp-host-watch-paths.json`; it watches only the isolated build inputs (`src/**`, `package.json`, `package-lock.json`, `tsconfig.json`, `Dockerfile`, `.dockerignore`) and excludes tests, migrations, docs, other services and shared repository files that this context never copies. `tests/product-host-delivery.test.mjs` proves relevant/unrelated selection, renames and deletions, Dockerfile-input coverage and the cutover state machine.

The contract stays fail-closed:

- `ops/coolify/product-service-delivery.json` still declares `z4ikllc2j5zvhjr2tyloovmg` as the image-backed production resource with `delivery: image`. The Git application is recorded only as `intended_production_uuid` with `cutover.status: NOT_PERFORMED`.
- A cutover is accepted only with COO authority, consumer readback, exact main SHA equal to the deployed SHA, authenticated MCP E2E, equivalent runtime secrets/configuration, and recorded rollback identity for both the image and Git deployments. The resource moves from non-production to production exactly once; it is never both.
- A failed or unauthorized cutover leaves the image resource serving its previous deployment and records no deployment SHA. Do not partially rewrite the Git application, DNS or watch paths.
- `.github/workflows/product-host-oci.yml` is retained until COO readback proves no active or rollback consumer of its GHCR image or digests. A Git cutover alone is not that proof.

## Mascot artifact lane

`product-mascot-owned-image.yml` remains an automatic artifact-only lane because its active and rollback consumers are not readable by coding agents. Removing it without COO readback could delete an existing rollback source. Mascot production remains Git-backed by owner declaration, but the OCI lane is not thereby proven unused.

## Evidence boundary

- Product Web production readback served `ed32d97be5bde8fcb324ee893839d3b7de63ac4d` from `https://panel.zariszlif.pl/__release.json`, matching `main` when observed. `/healthz` returned `ok`. This proves the public Web consumer, not that UUID `k0vwdsjazxguvgmh4qixjgxn` is the resource behind it.
- Product MCP Host `https://mcp.zariszlif.pl/health` returned `{"ok":true,"name":"zar-i-szlif-product-host-mcp","version":"0.1.1","environment":"production"}`. It exposes no source SHA or digest.
- Product Mascot Worker is private and has no public readback.
- Coolify configuration is intentionally unavailable to coding agents. The production UUIDs and Git/image delivery modes are owner-declared in ZARI-559; only the public Web release is independently verified.

## Current Web branch contract

Product Web's current Git-backed production ref is `main`, as recorded in `ops/coolify/product-web-watch-paths.json` and matched by the live release SHA. The older `ci-approved` promotion contract in `ops/coolify/CI_GATED_RELEASE.md` is historical and explicitly superseded; do not reactivate its controller as a second promoter.

## Product Web watch-path scope

The live build still uses the repository-root context and `ops/coolify/Dockerfile`. The watch manifest covers the inputs of the steps that produce the deployed image, not every source the Dockerfile's validation commands can read:

- `app/web/**` (served static sources, public assets, build script) and `app/plugin/**`: the app workspace build runs `node web/scripts/build-static.mjs` and `tsc -p plugin/tsconfig.json`, and the plugin is the runtime consumer of `app/web/dist/index.html`;
- the workspace/root `package.json`/`package-lock.json` files read by `npm ci`;
- the scripts the image build invokes: `scripts/install-git-hooks.mjs` (npm `prepare`), `scripts/lint.mjs` and `scripts/coolify-healthz-smoke.mjs`;
- the four registry modules concatenated by `app/web/scripts/build-static.mjs`;
- `ops/coolify/Dockerfile`, `ops/coolify/nginx.conf`, `ops/coolify/40-release-provenance.sh` and `.dockerignore`.

Validation-only sources stay out of the deploy trigger: `tests/**`, `app/cloudflare-worker/**`, `app/mcp-worker/**`, `app/website/**`, `scripts/**` beyond the three invoked scripts, other Product service roots (`mcp/product-host/**`, `ops/mascot-worker/**`), delivery metadata (`ops/service-build-roots.json`, `ops/coolify/product-service-delivery.json`, the watch manifest itself), documentation and CI workflow files. The native production E2E push trigger mirrors this manifest exactly, so its exact-SHA check never runs for a merge that cannot deploy; a manual dispatch may name the actually deployed SHA instead of the dispatched main revision. The Dockerfile also runs root lint, typecheck and tests as a fail-closed gate, but those commands read across every Product scope (including the MCP host and Mascot Worker); watching all of their inputs would recreate all-repo deploys and conflate separate service scopes, while a failing gate never replaces the previous healthy container. Protected Product CI validates those paths on every change. `tests/ci-path-coverage.test.mjs` enforces the list against the builder's actual registry imports, the Dockerfile's runtime copies and the app workspace build, including added, deleted and renamed paths. Applying the manifest to the Coolify resource remains COO's authorized release step with readback, health and rollback.
