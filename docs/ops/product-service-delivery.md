# Product service delivery paths

Date: 2026-12-17. Mascot watch-path and rollback state updated 2026-12-20 from operator readbacks. Scope: `jtrtdhrst/zar-i-szlif` Product services.

The machine-readable contract is `ops/coolify/product-service-delivery.json`; build contexts remain in `ops/service-build-roots.json`. Each Coolify resource has one role: production delivery, a non-production candidate/canary/retained rollback, or no role. An image publish is not a production promotion.

| Service | Production resource | Declared delivery | Evidence status |
| --- | --- | --- | --- |
| Product Web | `k0vwdsjazxguvgmh4qixjgxn` | Coolify Git watch paths (`ops/coolify/product-web-watch-paths.json`) | Public release readback verified; UUID owner-declared |
| Product Mascot Worker | `e8rnh91jkim7cladg7lqdmfu` | Coolify Git watch paths (`ops/coolify/product-mascot-worker-watch-paths.json`; applied, operator readback) | **UNVERIFIED**; private resource; GHCR artifact dispatch-only; no available rollback image |
| Product MCP Host | `xevk2uwgf7lgbnflyvwkaoqp` | Coolify Git watch paths (`ops/coolify/product-mcp-host-watch-paths.json`) | Public release and negative auth verified; UUID/image attested; authenticated E2E **NOT_VERIFIED** |

`xevk2uwgf7lgbnflyvwkaoqp` is the Git-backed production delivery path for Product MCP Host after the owner-authorized 2026-12-17 cutover. `z4ikllc2j5zvhjr2tyloovmg` is the retained image-backed rollback consumer and is no longer a production delivery path. `cs847jiwtuq5rlm8ntjeohgf` is the Product Web image canary and is never a production delivery path.

## MCP Host retained image and rollback

`.github/workflows/product-host-oci.yml` keeps the required PR verification (`Product MCP host tests and Docker build`) and builds the owned Dockerfile, but it no longer publishes automatically on main pushes. The GHCR tag has no automatic consumer: production is Git-backed, and the retained image-backed resource `z4ikllc2j5zvhjr2tyloovmg` is pinned to local registry tag `127.0.0.1:5000/zar-i-szlif-mcp-host:11a3ebbb8a0a034316eeb31deb7367b38571f0f8-04090dc2e20f`, not a GHCR tag. Publication is now an explicit `workflow_dispatch` on trusted main for manual rollback reproduction; it validates the exact 40-hex main-commit source, refuses to overwrite an existing retained tag, and verifies the immutable digest.

- **Owner:** COO.
- **Retire only after:** COO readback proves no active or rollback consumer of the GHCR image or its digests, authenticated MCP E2E is verified with a legitimate authorized session, and COO closes the rollback window for the saved Caddy route and the image deployment. Do not add a second publisher, scheduler or token.
- **Rollback consequence:** removing the publisher or the image before readback could delete the only tested rollback source. The saved route is `/root/coolify-release-backups/product-host-caddy-before-20261217T172539Z.conf` and the old image is `sha256:04090dc2…` (operator-attested).

## MCP Host native Git delivery contract

`xevk2uwgf7lgbnflyvwkaoqp` is the owner-declared Coolify GitHub App application for Product MCP Host: branch `main`, base directory `/mcp/product-host`, Dockerfile `/Dockerfile`, auto-deploy on. The repository-side watch contract is `ops/coolify/product-mcp-host-watch-paths.json`; it watches only the isolated build inputs (`src/**`, `package.json`, `package-lock.json`, `tsconfig.json`, `Dockerfile`, `.dockerignore`) and excludes tests, migrations, docs, other services and shared repository files that this context never copies. `tests/product-host-delivery.test.mjs` proves relevant/unrelated selection, renames and deletions, Dockerfile-input coverage and the cutover state machine.

The contract records the 2026-12-17 cutover receipt:

- `ops/coolify/product-service-delivery.json` declares `xevk2uwgf7lgbnflyvwkaoqp` as the production resource with `delivery: git`, `watch_manifest: ops/coolify/product-mcp-host-watch-paths.json` and `cutover.status: VERIFIED_PARTIAL`. `main_sha` equals `deployed_sha` (`164c8c67644731ee78578dd973b20add10773d6a`, current main at observation).
- `VERIFIED_PARTIAL` means the route cutover and the public readback were verified, but the authenticated MCP E2E was not: `authenticated_e2e_verified` is false with `authenticated_e2e_status: NOT_VERIFIED` and a recorded reason. It is never a live authenticated PASS and must not be promoted to `VERIFIED` without a real authorized session.
- A full `VERIFIED` receipt additionally requires authenticated MCP initialize/tools/list/read, independent readback of the running image digest, runtime environment equivalence, UUID/alias ownership and HOLD state, and an exercised rollback. Those remain open gaps.
- The target-specific HOLD is superseded only for this migration; no other HOLD is cleared.
- A failed or unauthorized cutover leaves the image resource serving its previous deployment and records no deployment SHA. Do not partially rewrite the Git application, DNS or watch paths.

## Mascot artifact lane

`.github/workflows/product-mascot-owned-image.yml` is retained as a dispatch-only OCI reproduction lane, not a production publisher. An operator audit of all registered Coolify applications/services and repository release/ops/workflow references found no active or rollback consumer of `ghcr.io/jtrtdhrst/product-mascot-worker`. Mascot Worker production is the native Coolify Git application `e8rnh91jkim7cladg7lqdmfu` (webhook deployment `6vymupl5w7u3grt8mtqr0mmj` built main `328a03f14f4f41dd7cc6e4f568949ef4471f3a80`; healthy running image `sha256:4d1b7479…`). No verified rollback image is available: the native rollback list is current-only, the recorded image `sha256:31e8019f…` is absent from Docker, and the previous revision `e326f58f…` has no recorded image identity. The preserved OCI archive is the current image, not a rollback. Main pushes therefore no longer publish automatically; an operator may reproduce a missing artifact only with an explicit `workflow_dispatch` on trusted `main`, which keeps the exact main-SHA check, the immutable digest verification and the existing GHCR artifacts.

- **Owner:** COO.
- **Retire only after:** COO readback proves no active or rollback consumer of the GHCR image or its digests and records the final disposition of the retained artifacts.
- **Rollback consequence:** no rollback image is currently available, so a rollback cannot be exercised; removing a GHCR artifact cannot remove one. The preserved archive is a current-image recovery checkpoint only. The audit is operator-attested: no coding agent can read the Coolify application.

## Mascot Worker rollback evidence

Observed 2026-12-20. Four identities are recorded separately in `ops/coolify/product-service-delivery.json` (`rollback_evidence`) and must never be conflated:

| Identity | Value | Meaning |
| --- | --- | --- |
| Actual previous revision | `e326f58f…` (deployment `zbj3…`) | The last prior deployment. Its exact image digest was never recorded. |
| Exact image identity | current `sha256:4d1b7479…`; recorded rollback `sha256:31e8019f…` absent | The only confirmed digest is the current image's. |
| Native availability | `CURRENT_ONLY` (`328a03f…` tag) | Coolify's rollback list exposes only the current tag; `docker_images_to_keep=2` is a cleanup limit, not availability. |
| Recoverable archive | `/root/coolify-release-backups/product-mascot-328a03f…` (`667c40ff…`) | A verified OCI checkpoint of the current image; it cannot restore the previous one. |

Status: `UNAVAILABLE`. Owner of the missing previous image: COO. No restore or re-tag was performed.

Cause: retention is count-based cleanup over application images, and Docker tags are mutable: a rebuild or redeploy can point a tag at a new image ID, leaving the older image untagged and prunable. The rollback identity was stored as a bare digest in prose, without a tag, revision or deployment binding and without an availability check, so it outlived the image. The exact eviction sequence and the previous digest are not determinable from the checkout: no Coolify credential is available to coding agents.

`tests/mascot-worker-delivery.test.mjs` validates this contract fail-closed: an `AVAILABLE` rollback requires the previous revision in the native list with the exact digest bound to it; current-only, missing, stale, archive-only and current-image-as-rollback evidence are rejected.

## Mascot Worker watch-path scope

`e8rnh91jkim7cladg7lqdmfu` is the owner-declared Git-backed Coolify application for Product Mascot Worker: branch `main`, base directory `/ops/mascot-worker`, Dockerfile `/Dockerfile`. The repository-side watch contract is `ops/coolify/product-mascot-worker-watch-paths.json`:

- `ops/mascot-worker/Dockerfile`;
- `ops/mascot-worker/mascot-factory.mjs` and `ops/mascot-worker/mascot-factory-service.mjs`, the two runtime scripts the image `COPY`s (the service imports the runner from the same context);
- `ops/mascot-worker/reference-pins.json`, the brand-lock pin file the image `COPY`s.

No source outside `ops/mascot-worker` is a build input: the Dockerfile copies only those three files, both scripts use Node's standard library only, and the `scripts/` paths are compatibility shims that import from `ops/mascot-worker`, never the reverse. The context has no `.dockerignore`; the repository-root `.dockerignore` is not read for a build whose context is the base directory `ops/mascot-worker`. `README.md`, docs, tests, the OCI artifact workflow and delivery metadata never change the image: under the previously declared `ops/mascot-worker/**` watch, the native matcher (`*` does not cross `/`, `**` does) selected `ops/mascot-worker/README.md`, so a docs-only commit rebuilt and redeployed production. Additions, deletions and both sides of a rename are evaluated, so a rename into or out of the watched set triggers on the watched side. `tests/mascot-worker-delivery.test.mjs` proves the exact input closure, the native matcher semantics and relevant/unrelated selection.

The live application now matches this contract: an operator readback of the native Coolify application on 2026-12-20 (ZARI-597 completed) shows branch `main`, base directory `/ops/mascot-worker`, Dockerfile `/Dockerfile`, Auto Deploy on, and Watch Paths exactly the four entries above. This is operator evidence recorded by COO in `ops/coolify/product-service-delivery.json` (`watch_application.status: APPLIED_OPERATOR_READBACK`), not something a coding agent can read or verify: no Coolify credential is available to coding agents.

How to verify, and what each surface proves:

- **General > Build > Watch Paths** is the repository-root-relative include list the native matcher evaluates for a Git-backed deployment; **Advanced > Deployment > Auto Deploy** is the switch that lets the push webhook deploy when a changed path matches. A saved setting or a webhook delivery alone proves neither a match nor a deployment.
- **Deployment Logs** show the webhook payload and the commit SHA that was built; that SHA must equal the intended push. The last successful webhook deployment, `6vymupl5w7u3grt8mtqr0mmj` at `328a03f14f4f41dd7cc6e4f568949ef4471f3a80`, predates this watch-path change, so it proves the old configuration only. The first genuine affected push after the change is the first proof of the applied setting, together with no unrelated production deployment.
- **Runtime readiness**: the image exposes `/healthz` with a Docker `HEALTHCHECK`, but the private authenticated render, readiness and visual QA of the running service stay **UNVERIFIED** unless an independent operator readback proves them. A green Coolify deployment is not that proof.
- **Rollback**: `ops/mascot-worker/**` is retained as `rollback_watch_paths` (rollback history); restoring it widens rebuild triggers again, including docs-only commits. The deployment rollback image is **not available** (native list current-only; previous revision `e326f58f…` has no recorded image identity; owner COO). Coolify settings remain COO-owned.

## Evidence boundary

- Product Web production readback served `ed32d97be5bde8fcb324ee893839d3b7de63ac4d` from `https://panel.zariszlif.pl/__release.json`, matching `main` when observed. `/healthz` returned `ok`. This proves the public Web consumer, not that UUID `k0vwdsjazxguvgmh4qixjgxn` is the resource behind it.
- Product MCP Host `https://mcp.zariszlif.pl/health` returned `{"ok":true,"name":"zar-i-szlif-product-host-mcp","version":"0.1.1","environment":"production"}`, and `https://mcp.zariszlif.pl/__release.json` returned `{"commit":"164c8c67644731ee78578dd973b20add10773d6a","source":"jtrtdhrst/zar-i-szlif"}`, matching `main` at observation. Anonymous and invalid-bearer MCP `initialize` returned 401, `GET /mcp` returned 405 and protected-resource metadata returned 200. Authenticated MCP E2E is **NOT_VERIFIED**: no legitimate Supabase session was available, so no live authenticated PASS is recorded.
- The running image digest `sha256:46af07cb…`, the seven runtime environment values, UUID/alias ownership and the HOLD readback are operator/COO-attested only: the scoped COO Coolify credential returns 404 for both application UUIDs. The retained old image `sha256:04090dc2…` and the saved Caddy route are likewise operator-attested, not independently verified.
- Product Mascot Worker is private and has no public readback. Its Coolify Watch Paths and Auto Deploy values were read back by the operator on 2026-12-20, but no Coolify credential is available to coding agents: the readback is operator evidence, not independent verification. The GHCR consumer audit, the running image digest and the native rollback availability are operator-declared, not independently verified from this checkout; the recorded rollback image is absent.
- Coolify configuration is intentionally unavailable to coding agents. The production UUIDs and Git/image delivery modes are owner-declared in ZARI-559; the public Web and MCP release readbacks are independently verified, and the MCP UUID binding is attested.
- `panel.zariszlif.pl` was unchanged by the MCP Host cutover.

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
