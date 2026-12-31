import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
test("recovered product web app is buildable from this repo", () => {
  for (const file of ["panel/package.json", "panel/Dockerfile", "panel/scripts/build-static.mjs", "ops/coolify/Dockerfile", "ops/coolify/nginx.conf", "registry/kompas/ui/kompas-button.js"]) assert.ok(existsSync(file), "missing product build input: " + file);
  assert.equal(existsSync("app/web"), false, "the panel has one canonical source folder");
});
test("product and infrastructure repositories stay separate", () => {
  for (const infra of ["mcp-bridges", "paperclip-mcp", "ubuntu-mcp", "comfyui-mcp", "plasmic-mcp", "coolify-mcp"]) assert.equal(existsSync(infra), false, "infra must live in harness: " + infra);
  assert.ok(existsSync("mcp/README.md"));
});
test("recovering product runtime must not reactivate Cloudflare Worker publishing", () => {
  assert.equal(existsSync(".github/workflows/cloudflare-worker-release.yml"), false);
  const dockerfile = readFileSync("ops/coolify/Dockerfile", "utf8");
  assert.match(dockerfile, /COPY --from=build \/app\/panel\/dist/);
  assert.match(dockerfile, /nginx:alpine/);
});

test("legacy code-index metadata and active references are removed without dropping decisions", () => {
  const legacy = ["repo", "wise"].join("");
  const legacyDir = "." + legacy;
  assert.equal(existsSync(legacyDir), false, "legacy metadata directory must be removed");
  for (const file of [
    "scripts/ci-path-coverage.mjs",
    "docs/knowledge/AGENT-LOOKUP.md",
    "docs/decisions/0001-product-repository-owner.md",
    "docs/decisions/0002-product-runtime-evidence.md",
    "docs/architecture/CURRENT-RUNTIME-2026-11-09.md",
    "docs/native-release-pipeline.md",
  ]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(legacy, "i"), file);
  }
  for (const decision of [
    "docs/decisions/0001-product-repository-owner.md",
    "docs/decisions/0002-product-runtime-evidence.md",
  ]) assert.ok(existsSync(decision), decision);
});

test("active Worker configuration has no retired vector index and keeps Qdrant knowledge", () => {
  for (const file of [
    "app/cloudflare-worker/wrangler.jsonc",
    "app/cloudflare-worker/wrangler.panel.jsonc",
    "app/mcp-worker/wrangler.jsonc",
  ]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /vectorize/i, file);
  }
  for (const file of [
    "panel/plugin/knowledge/qdrant.ts",
    "panel/plugin/knowledge/retrieval.ts",
    "panel/plugin/knowledge/mcp-tools.ts",
  ]) assert.ok(existsSync(file), file);
});
