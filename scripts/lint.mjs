import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const files = [
  "panel/scripts/build-static.mjs",
  "panel/scripts/skill-completion-task-test.mjs",
  "panel/plugin/index.ts",
  "panel/plugin/server.ts",
  "panel/plugin/ui.ts",
  "panel/plugin/rag.ts",
  "panel/plugin/auth.ts",
  "panel/plugin/knowledge/schema.ts",
  "panel/plugin/knowledge/embeddings.ts",
  "panel/plugin/knowledge/qdrant.ts",
  "panel/plugin/knowledge/memory.ts",
  "panel/plugin/knowledge/pipeline.ts",
  "panel/plugin/knowledge/retrieval.ts",
  "panel/plugin/knowledge/mcp-tools.ts",
  "panel/plugin/knowledge/sources.ts",
  "panel/plugin/contract.test.mjs",
  "scripts/mcp-qdrant-verify.mjs",
  "app/cloudflare-worker/build-worker.mjs",
  "app/cloudflare-worker/worker.js",
  "scripts/assert-release-provenance.mjs",
  "scripts/release-targets.mjs",
  "scripts/check-mcp-endpoints.mjs",
  "scripts/validate-frontend.mjs",
  "scripts/ci-path-coverage.mjs",
  "scripts/mascot-factory.mjs",
  "scripts/mascot-factory-service.mjs",
  "ops/mascot-worker/mascot-factory.mjs",
  "ops/mascot-worker/mascot-factory-service.mjs",
  "tests/mascot-factory-service.test.mjs",
  "scripts/validate-client-modules.mjs",
  "scripts/validate-website.mjs",
  "tests/product-boundary.test.mjs",
  "tests/ci-path-coverage.test.mjs",
];

for (const file of files) {
  execFileSync(process.execPath, ["--check", resolve(file)], { stdio: "inherit" });
}
