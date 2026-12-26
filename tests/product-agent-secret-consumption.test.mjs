import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const workflowPath = ".github/workflows/product-agent-secret-consumption.yml";
const workflow = readFileSync(resolve(repo, workflowPath), "utf8");

test("secret consumption workflow is manual-only on main with read-only permissions", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  push:/m);
  assert.doesNotMatch(workflow, /^  pull_request/m);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/);
});

test("secret consumption workflow checks out before git-dependent checks", () => {
  const checkoutIndex = workflow.indexOf("actions/checkout@v4");
  const gitRevParseIndex = workflow.indexOf("git rev-parse --verify HEAD");
  assert.ok(checkoutIndex >= 0 && gitRevParseIndex >= 0);
  assert.ok(checkoutIndex < gitRevParseIndex, "checkout must precede git rev-parse");
  assert.match(workflow, /persist-credentials: false/);
});

test("secret consumption workflow uses explicit named repository secrets", () => {
  assert.match(workflow, /CLIENT_ID: \$\{\{ secrets\.CLIENT_ID \}\}/);
  assert.match(workflow, /CLIENT_SECRET: \$\{\{ secrets\.CLIENT_SECRET \}\}/);
  assert.match(workflow, /GOOGLE_INTEGRATION_CLIENT_ID: \$\{\{ secrets\.CLIENT_ID \}\}/);
  assert.match(workflow, /GOOGLE_INTEGRATION_CLIENT_SECRET: \$\{\{ secrets\.CLIENT_SECRET \}\}/);
});

test("secret consumption workflow validates presence without disclosing values or lengths", () => {
  assert.match(workflow, /test -n "\$CLIENT_ID"/);
  assert.match(workflow, /test -n "\$CLIENT_SECRET"/);
  assert.doesNotMatch(workflow, /length=%s|client_id_length|client_secret_length/);
  // Presence may be logged, but never the secret value or an interpolation of it.
  assert.doesNotMatch(workflow, /echo .*"\$CLIENT_ID"|echo .*\$\{?CLIENT_ID\}?[^ ]/);
});

test("secret consumption workflow scopes secrets to consuming steps", () => {
  // Job-level env must not expose CLIENT_ID/CLIENT_SECRET.
  const jobEnvBlock = workflow.match(/jobs:\n  consume-product-google-client-secrets:[\s\S]*?steps:/)?.[0] ?? "";
  assert.doesNotMatch(jobEnvBlock, /CLIENT_ID: \$\{\{ secrets\.CLIENT_ID \}\}/);
  assert.doesNotMatch(jobEnvBlock, /CLIENT_SECRET: \$\{\{ secrets\.CLIENT_SECRET \}\}/);
});