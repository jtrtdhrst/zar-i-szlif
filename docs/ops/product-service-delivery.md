# Product service delivery paths

Date: 2026-12-16. Scope: `jtrtdhrst/zar-i-szlif` Product services.

The machine-readable contract is `ops/coolify/product-service-delivery.json`; build contexts remain in `ops/service-build-roots.json`. Each Coolify resource has one role: production delivery, a non-production candidate/canary, or no role. A service with a Git-backed production path must not also publish an image automatically on `main`.

| Service | Production resource | Delivery | Rollback |
| --- | --- | --- | --- |
| Product Web | `k0vwdsjazxguvgmh4qixjgxn` | Coolify Git watch paths (`ops/coolify/product-web-watch-paths.json`) | Previous Coolify deployment |
| Product Mascot Worker | `e8rnh91jkim7cladg7lqdmfu` | Coolify Git watch paths | Previous Coolify deployment |
| Product MCP Host | `z4ikllc2j5zvhjr2tyloovmg` | Image digest published by `.github/workflows/product-host-oci.yml` | Previous Coolify image digest |

`xevk2uwgf7lgbnflyvwkaoqp` is the private Git candidate for Product MCP Host, and `cs847jiwtuq5rlm8ntjeohgf` is the Product Web image canary. Neither is a production delivery path.

`product-mascot-owned-image.yml` remains a manual artifact lane (`workflow_dispatch` only). It is useful for an explicitly authorized image/rollback exercise, but it is not a second automatic publisher for the Git-backed Mascot production resource.

## Evidence boundary

- Product Web production readback served `ed32d97be5bde8fcb324ee893839d3b7de63ac4d` from `https://panel.zariszlif.pl/__release.json`, matching `main` when observed. `/healthz` returned `ok`.
- Product MCP Host `https://mcp.zariszlif.pl/health` returned `{"ok":true,"name":"zar-i-szlif-product-host-mcp","version":"0.1.1","environment":"production"}`. It does not expose a release SHA, so its exact deployed digest is **UNVERIFIED** from public readback.
- Product Mascot Worker is private. Its running revision and digest are **UNVERIFIED** from this checkout; the Git-backed delivery mode is the owner-declared topology in ZARI-559, not a public readback.
