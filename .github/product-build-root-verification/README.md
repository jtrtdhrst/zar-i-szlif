# Product source build-root verification

This workflow is a non-publishing pull-request verifier. It builds the three source-owned Dockerfiles from their declared contexts and runs root-selection regression tests. It does not write to Coolify or a container registry and does not issue a release/admission check.

## Source roots and deployment routes

- Web (`k0vwdsjazxguvgmh4qixjgxn`): build context `app/web`, with named contexts `registry=./registry` and `config=./ops/coolify`. The current Product CI and Web-owned-image workflows use this contract. The Web OCI lane is artifact-only; it is not production authorization.
- Mascot Worker (`e8rnh91jkim7cladg7lqdmfu`): build context `ops/mascot-worker`, Dockerfile `ops/mascot-worker/Dockerfile`. This verifies the current isolated source tree; it does not prove that the live `ci-approved` selector has been cut over.
- Product MCP Host (`xevk2uwgf7lgbnflyvwkaoqp`): build context `mcp/product-host`, Dockerfile `mcp/product-host/Dockerfile`. Pinned image UUIDs `z4ikllc2j5zvhjr2tyloovmg` and `cs847jiwtuq5rlm8ntjeohgf` remain distinct targets.

The owner-provided live selector readback says Web currently uses branch `main`, Base Directory `/`, Dockerfile `ops/coolify/Dockerfile`, and a broad watch; it is not the `app/web/Dockerfile` plus two named inputs validated here, and the parent says the Product source lane expects `ci-approved`. The current official Coolify docs (`Dockerfile` and `General settings`, checked 2026-12-13) describe Dockerfile-from-Git Base Directory as the build context and list the Dockerfile path/build stage controls; they do not document named BuildKit contexts for this deployment method. The docs do describe Compose build contexts, but the live selector readback identifies this as a Dockerfile application, not Compose. This establishes that the current recorded selector does not supply the tested Web build contract; it does not prove that no custom native mechanism exists. Native named-context capability and the current app's effective settings need COO readback; no API/native-setting write is authorized here. If the existing Git-backed route cannot supply the named inputs, use only the already-reviewed immutable image route with target-specific authorization; do not silently substitute a repository-root build or change live settings here.

## Validation scope

The PR trigger includes each service root and Web named input, Mascot compatibility entry points, source-root manifest, relevant source build workflows and tests. Every matching PR runs all three Docker builds, so shared inputs and multi-root changes cannot omit a destination. The focused test checks all five UUID dispositions, verifies positive source-root trigger coverage, and rejects unrelated negative-path coverage such as docs, Cloudflare Worker, and the COO release-gate tree.

All builds are disposable, exact-PR-source validation on GitHub-hosted runners. No secrets, package-write permission, `pull_request_target`, image push, deploy, paid render, or release authorization is used.
